# package-windows.ps1 — assemble the portable Windows app directory and zip.
#
# The build produces artifacts in separate places (CLI dist, Tauri release, helper).
# This script is the single packaging boundary: one directory, relocatable wrappers,
# then one zip for install.ps1.
#
#   .\scripts\package-windows.ps1 -RuntimeDir D:\Working\ton-runtime
#   .\scripts\package-windows.ps1 -RuntimeDir D:\Working\ton-runtime -DesktopExe ...\ton-desktop.exe -WechatHelper ...\wechat-helper.exe
#
# RuntimeDir must contain node\node.exe and app\dist\bundle\cli.js. The desktop exe
# defaults to RuntimeDir\ton-desktop.exe (or -DesktopExe).

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$RuntimeDir,
    [string]$OutDir = $(Join-Path (Resolve-Path "$PSScriptRoot\..").Path "dist"),
    [string]$DesktopExe = "",
    [string]$WechatHelper = "",
    [switch]$NoZip
)

$ErrorActionPreference = "Stop"

$runtime = (Resolve-Path $RuntimeDir).Path
$node = Join-Path $runtime "node\node.exe"
$cli = Join-Path $runtime "app\dist\bundle\cli.js"
if (-not (Test-Path $node)) { throw "缺少 node\node.exe: $runtime" }
if (-not (Test-Path $cli)) { throw "缺少 app\dist\bundle\cli.js: $runtime" }

$desktop = if ($DesktopExe) { (Resolve-Path $DesktopExe).Path } else { Join-Path $runtime "ton-desktop.exe" }
if (-not (Test-Path $desktop)) { throw "缺少 ton-desktop.exe（用 -DesktopExe 指定）" }
$helper = if ($WechatHelper) { (Resolve-Path $WechatHelper).Path } else { Join-Path $runtime "wechat-helper.exe" }
if (-not (Test-Path $helper)) { Write-Warning "没有 wechat-helper.exe；微信 helper 将不可用" }

$stageRoot = Join-Path $OutDir "ton-windows-x64"
if (Test-Path $stageRoot) { Remove-Item -LiteralPath $stageRoot -Recurse -Force }
New-Item -ItemType Directory -Force -Path $stageRoot | Out-Null

Write-Host "==> 复制运行时到 $stageRoot"
Copy-Item -Path (Join-Path $runtime "*") -Destination $stageRoot -Recurse -Force
Copy-Item -LiteralPath $desktop -Destination (Join-Path $stageRoot "ton-desktop.exe") -Force
if (Test-Path $helper) {
    Copy-Item -LiteralPath $helper -Destination (Join-Path $stageRoot "wechat-helper.exe") -Force
}

# All launchers are relative so the directory can be moved or installed anywhere.
Set-Content -Path (Join-Path $stageRoot "ton.cmd") -Value @"
@echo off
"%~dp0node\node.exe" "%~dp0app\dist\bundle\cli.js" %*
"@ -Encoding ASCII
Set-Content -Path (Join-Path $stageRoot "ton-mcp.cmd") -Value @"
@echo off
"%~dp0node\node.exe" "%~dp0app\dist\bundle\cli.js" mcp serve %*
"@ -Encoding ASCII
Set-Content -Path (Join-Path $stageRoot "ton-desktop-launch.cmd") -Value @"
@echo off
set PATH=%~dp0node;%PATH%
set TON_BIN=%~dp0app\dist\bundle\cli.js
start "" "%~dp0ton-desktop.exe" --hidden
"@ -Encoding ASCII
New-Item -ItemType Directory -Force -Path (Join-Path $stageRoot "bin") | Out-Null
Set-Content -Path (Join-Path $stageRoot "bin\ton.cmd") -Value @"
@echo off
"%~dp0..\node\node.exe" "%~dp0..\app\dist\bundle\cli.js" %*
"@ -Encoding ASCII
Set-Content -Path (Join-Path $stageRoot "bin\ton-mcp.cmd") -Value @"
@echo off
"%~dp0..\node\node.exe" "%~dp0..\app\dist\bundle\cli.js" mcp serve %*
"@ -Encoding ASCII

$version = (Get-Content (Join-Path $stageRoot "app\package.json") -Raw | ConvertFrom-Json).version
if ($version) { Set-Content -Path (Join-Path $stageRoot "VERSION") -Value $version -Encoding ASCII }

$zip = Join-Path $OutDir "ton-windows-x64.zip"
if (-not $NoZip) {
    if (Test-Path $zip) { Remove-Item -LiteralPath $zip -Force }
    Write-Host "==> 打包 $zip"
    Compress-Archive -Path (Join-Path $stageRoot "*") -DestinationPath $zip -CompressionLevel Optimal
}
Write-Host "==> 完成: $stageRoot"
