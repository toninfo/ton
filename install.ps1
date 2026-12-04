# install.ps1 — 从 GitHub Releases 安装 ton 预编译二进制到用户 PATH（Windows）。
#
#   irm https://raw.githubusercontent.com/toninfo/ton/main/install.ps1 | iex
#
# 参数 / 环境变量：
#   -Version     例如 v1.1.1（默认：latest）
#   -InstallDir  默认：$env:LOCALAPPDATA\ton
#   -BinDir      默认：<InstallDir>\bin（会加入用户 PATH）
#   -Repo        默认：toninfo/ton
#   -ArchivePath 本地 zip（开发/内网安装用；不下载 release）
#
# 资产名优先 ton-windows-<arch>.zip，兼容旧名 pi-windows-<arch>.zip

[CmdletBinding()]
param(
    [string]$Version = $env:TON_VERSION,
    [string]$InstallDir = $(if ($env:TON_INSTALL_DIR) { $env:TON_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "ton" }),
    [string]$BinDir = $(if ($env:TON_BIN_DIR) { $env:TON_BIN_DIR } else { Join-Path $env:LOCALAPPDATA "ton\bin" }),
    [string]$Repo = $(if ($env:TON_REPO) { $env:TON_REPO } else { "toninfo/ton" }),
    [string]$ArchivePath = $env:TON_ARCHIVE,
    [switch]$NoStartup
)

$ErrorActionPreference = "Stop"

# 默认把 PATH shim 放进同一个安装目录；显式 -BinDir / TON_BIN_DIR 才另放。
if (-not $PSBoundParameters.ContainsKey('BinDir') -and -not $env:TON_BIN_DIR) {
    $BinDir = Join-Path $InstallDir "bin"
}

# Windows PowerShell 5.x 默认协议栈偏旧时，大文件/跳转易半截失败
try {
    [Net.ServicePointManager]::SecurityProtocol = `
        [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch { }

# 预编译包至少几十 MB；过小几乎一定是截断或下成了 HTML
$script:MinZipBytes = 5MB

function Get-Arch {
    # Release 资产：windows-x64 / windows-arm64
    switch ($env:PROCESSOR_ARCHITECTURE) {
        "AMD64" { "x64"; break }
        "ARM64" { "arm64"; break }
        default { throw "不支持的架构: $($env:PROCESSOR_ARCHITECTURE)" }
    }
}

function Resolve-Tag([string]$ver) {
    if ($ver) {
        if ($ver -notmatch '^v') { return "v$ver" }
        return $ver
    }
    # Prefer /releases/latest redirect — api.github.com 常被限流
    try {
        $resp = Invoke-WebRequest -Uri "https://github.com/$Repo/releases/latest" `
            -MaximumRedirection 0 -ErrorAction SilentlyContinue -UseBasicParsing
    } catch {
        $resp = $_.Exception.Response
    }
    if ($resp -and $resp.Headers["Location"]) {
        $loc = [string]$resp.Headers["Location"]
        $tag = ($loc -split "/")[-1]
        if ($tag -match '^v\d') { return $tag }
    }
    try {
        $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest"
        if ($rel.tag_name) { return $rel.tag_name }
    } catch {
        # fall through
    }
    throw "无法解析 $Repo 的 latest release（可设 -Version v1.1.1 重试）"
}

function Ensure-UserPath([string]$dir) {
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    if (-not $userPath) { $userPath = "" }
    $parts = $userPath -split ';' | Where-Object { $_ -and $_.Trim() -ne "" }
    if ($parts -contains $dir) {
        return $false
    }
    $newPath = if ($userPath.TrimEnd(';')) { "$userPath;$dir" } else { $dir }
    [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
    # 当前会话立刻可用
    if (-not (($env:Path -split ';') -contains $dir)) {
        $env:Path = "$dir;$env:Path"
    }
    return $true
}

# 校验本地 zip：魔数 + 体积 + 能打开 ZipArchive（避免「找不到中央目录结尾」）
function Test-TonZip([string]$path) {
    if (-not (Test-Path $path)) { return $false }
    $len = (Get-Item $path).Length
    if ($len -lt $script:MinZipBytes) { return $false }

    $fs = [System.IO.File]::OpenRead($path)
    try {
        $hdr = New-Object byte[] 4
        if ($fs.Read($hdr, 0, 4) -ne 4) { return $false }
        # ZIP local file header: PK\x03\x04
        if ($hdr[0] -ne 0x50 -or $hdr[1] -ne 0x4B -or $hdr[2] -ne 0x03 -or $hdr[3] -ne 0x04) {
            return $false
        }
    } finally {
        $fs.Dispose()
    }

    try {
        Add-Type -AssemblyName System.IO.Compression -ErrorAction SilentlyContinue | Out-Null
        $fs2 = [System.IO.File]::OpenRead($path)
        try {
            $zip = New-Object System.IO.Compression.ZipArchive($fs2, [System.IO.Compression.ZipArchiveMode]::Read)
            try {
                # 读 Entries 会强制解析中央目录；截断包在这里失败
                $null = $zip.Entries.Count
                return ($zip.Entries.Count -gt 0)
            } finally {
                $zip.Dispose()
            }
        } finally {
            $fs2.Dispose()
        }
    } catch {
        return $false
    }
}

function Save-UrlToFile([string]$url, [string]$outFile) {
    # WebClient 对 GitHub 302 → release-assets 大文件比部分 IWR 实现更稳
    $wc = New-Object System.Net.WebClient
    try {
        $wc.Headers.Add("User-Agent", "ton-install.ps1")
        $wc.DownloadFile($url, $outFile)
    } finally {
        $wc.Dispose()
    }
}

function Get-ReleaseArchive([string]$tag, [string]$platform, [string]$destDir) {
    $candidates = @(
        "ton-$platform.zip",
        "pi-$platform.zip"
    )
    $lastHint = ""
    foreach ($name in $candidates) {
        $url = "https://github.com/$Repo/releases/download/$tag/$name"
        $zipPath = Join-Path $destDir $name
        Write-Host "==> 尝试 $url"
        $ok = $false
        for ($attempt = 1; $attempt -le 3; $attempt++) {
            Remove-Item -Force $zipPath -ErrorAction SilentlyContinue
            try {
                if ($attempt -gt 1) {
                    Write-Host "==> 重试 $attempt/3 ..."
                }
                Save-UrlToFile -url $url -outFile $zipPath
                $bytes = if (Test-Path $zipPath) { (Get-Item $zipPath).Length } else { 0 }
                Write-Host ("==> 已下载 {0:N1} MB" -f ($bytes / 1MB))
                if (Test-TonZip $zipPath) {
                    $ok = $true
                    break
                }
                $lastHint = "文件损坏或不完整（$bytes bytes）。常见原因：下载被截断、代理 MITM、下到了 HTML 错误页。"
                Write-Host "==> $lastHint"
            } catch {
                $lastHint = "$_"
                Write-Host "==> 下载失败: $_"
            }
        }
        if ($ok) {
            return @{ Name = $name; Path = $zipPath }
        }
        Remove-Item -Force $zipPath -ErrorAction SilentlyContinue
    }
    throw @"
未拿到可用的 $platform 发布包（已试: $($candidates -join ', ')）。
$lastHint
请用浏览器下载后核对体积约 80+ MB：
  https://github.com/$Repo/releases/tag/$tag
或开稳定代理后重跑：
  irm https://raw.githubusercontent.com/toninfo/ton/main/install.ps1 | iex
"@
}

$arch = Get-Arch
$tag = if ($ArchivePath -and -not $Version) { "local" } else { Resolve-Tag $Version }
$platform = "windows-$arch"

Write-Host "==> 解析 tag $tag / $platform"
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("ton-install-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    $archive = if ($ArchivePath) {
        if (-not (Test-Path $ArchivePath)) { throw "本地归档不存在: $ArchivePath" }
        @{ Name = (Split-Path -Leaf $ArchivePath); Path = (Resolve-Path $ArchivePath).Path }
    } else {
        Get-ReleaseArchive -tag $tag -platform $platform -destDir $tmp
    }

    # 先解到临时目录，成功后再替换安装目录，避免半截失败把旧安装删光
    $extractDir = Join-Path $tmp "extract"
    New-Item -ItemType Directory -Path $extractDir | Out-Null
    Write-Host "==> 解压到临时目录"
    Expand-Archive -Path $archive.Path -DestinationPath $extractDir -Force

    Write-Host "==> 安装到 $InstallDir"
    # 升级时不要让正在运行的桌面/采集器占着旧文件。
    Get-Process ton-desktop -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -and $_.Path.StartsWith($InstallDir, [StringComparison]::OrdinalIgnoreCase) } |
        Stop-Process -Force -ErrorAction SilentlyContinue
    if (Test-Path $InstallDir) {
        Remove-Item -Recurse -Force $InstallDir
    }
    New-Item -ItemType Directory -Path $InstallDir | Out-Null
    Copy-Item -Path (Join-Path $extractDir "*") -Destination $InstallDir -Recurse -Force

    # 统一便携包：桌面 + node + app（CLI/MCP）+ helper 都在同一个目录。
    $desktop = Join-Path $InstallDir "ton-desktop.exe"
    $node = Join-Path $InstallDir "node\node.exe"
    $cli = Join-Path $InstallDir "app\dist\bundle\cli.js"
    if ((Test-Path $desktop) -and (Test-Path $node) -and (Test-Path $cli)) {
        New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
        $nodeQ = "%~dp0..\node\node.exe"
        $cliQ = "%~dp0..\app\dist\bundle\cli.js"
        if ($BinDir.TrimEnd('\') -ieq (Join-Path $InstallDir 'bin')) {
            $nodeQ = "%~dp0node\node.exe"
            $cliQ = "%~dp0app\dist\bundle\cli.js"
        }
        Set-Content -Path (Join-Path $BinDir "ton.cmd") -Value "@ECHO off`r`n`"$nodeQ`" `"$cliQ`" %*`r`n" -Encoding ASCII
        Set-Content -Path (Join-Path $BinDir "ton-mcp.cmd") -Value "@ECHO off`r`n`"$nodeQ`" `"$cliQ`" mcp serve %*`r`n" -Encoding ASCII
        Set-Content -Path (Join-Path $BinDir "pi.cmd") -Value "@ECHO off`r`n`"$nodeQ`" `"$cliQ`" %*`r`n" -Encoding ASCII
        $launcher = Join-Path $InstallDir "ton-desktop-launch.cmd"
        Set-Content -Path $launcher -Value @"
@echo off
set PATH=%~dp0node;%PATH%
set TON_BIN=%~dp0app\dist\bundle\cli.js
start "" "%~dp0ton-desktop.exe" --hidden
"@ -Encoding ASCII
        if (-not $NoStartup) {
        $startup = Join-Path ([Environment]::GetFolderPath('Startup')) "ton-desktop.lnk"
        try {
            $shell = New-Object -ComObject WScript.Shell
            $shortcut = $shell.CreateShortcut($startup)
            $shortcut.TargetPath = $launcher
            $shortcut.WorkingDirectory = $InstallDir
            $shortcut.Arguments = ""
            $shortcut.Save()
        } catch {
            Write-Warning "创建开机自启快捷方式失败（可手动添加）: $_"
        }
        }
        $pathAdded = Ensure-UserPath $BinDir
        Write-Host "==> 已安装 ton $tag（统一目录）"
        Write-Host "  程序目录: $InstallDir"
        Write-Host "  命令:     $BinDir\ton.cmd"
        if ($pathAdded) { Write-Host "  已把 $BinDir 写入用户 PATH（新开终端后全局可用）" }
        & $node $cli --version
        Write-Host "==> 桌面启动: $launcher"
        return
    }

    # 兼容旧的 CLI-only 发布包（ton.exe / pi.exe）。
    $exe = $null
    foreach ($name in @("ton.exe", "pi.exe")) {
        $candidate = Join-Path $InstallDir $name
        if (Test-Path $candidate) { $exe = $candidate; break }
    }
    if (-not $exe) {
        $nested = Get-ChildItem -Path $InstallDir -Include @("ton.exe", "pi.exe") -Recurse -ErrorAction SilentlyContinue |
            Select-Object -First 1
        if ($nested) { $exe = $nested.FullName; $InstallDir = Split-Path -Parent $exe }
        else { throw "未找到 ton.exe / pi.exe（归档布局异常）" }
    }

    New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
    $abs = $exe.Replace('"', '""')
    Set-Content -Path (Join-Path $BinDir "ton.cmd") -Value "@ECHO off`r`n`"$abs`" %*`r`n" -Encoding ASCII
    Set-Content -Path (Join-Path $BinDir "pi.cmd") -Value "@ECHO off`r`n`"$abs`" %*`r`n" -Encoding ASCII
    $pathAdded = Ensure-UserPath $BinDir
    Write-Host "==> 已安装 ton $tag"
    Write-Host "  程序目录: $InstallDir"
    Write-Host "  命令:     $BinDir\ton.cmd"
    if ($pathAdded) { Write-Host "  已把 $BinDir 写入用户 PATH（新开终端后全局可用）" }
    & $exe --version
    Write-Host "==> 启动: ton"
}
finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
