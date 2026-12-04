# Ton Desktop

Tauri v2 desktop shell for ton. It adds a tray and a panel while the assistant tick runs in the background; the UI is embedded at build time.

## Dev

```bash
cd packages/desktop
npm run dev
```

## Build

```bash
cd packages/desktop
npm run build
# binary: src-tauri/target/release/ton-desktop
```

## Check

```bash
cd packages/desktop
npm run check
```

## Windows 部署

Windows 统一用一个便携目录（参考 `D:\Working\ton-runtime`）：

```text
ton-windows-x64/
  ton-desktop.exe
  node/
  app/
  bin/ton.cmd
  ton.cmd
  ton-mcp.cmd
  wechat-helper.exe
  ton-desktop-launch.cmd
```

先准备构建产物，再用 `scripts/package-windows.ps1` 统一打包：

```powershell
# 在仓库根目录
.\scripts\package-windows.ps1 -RuntimeDir D:\Working\ton-runtime
# 输出 dist\ton-windows-x64\ 和 dist\ton-windows-x64.zip
```

`RuntimeDir` 必须是已经可运行的运行时（`node\node.exe` + `app\dist\bundle\cli.js` + `wechat-helper.exe`）；
脚本会把桌面包、相对路径 launcher、`bin` shim 和版本号放进同一个目录并压缩。

安装用 `install.ps1`，默认解压到 `%LOCALAPPDATA%\ton`，PATH 只加该目录下的 `bin`，并创建开机自启快捷方式：

```powershell
irm https://raw.githubusercontent.com/toninfo/ton/main/install.ps1 | iex
# 或本地包：
.\install.ps1 -ArchivePath .\dist\ton-windows-x64.zip
```

归档同步用 cwRsync 时，`mirror/config.json` 的 `sync.rsync` 指向 `rsync.exe`；程序会优先使用同目录的
Cygwin `ssh.exe`，无需把 cwRsync 加进全局 `PATH`。

两台机器是对等节点：先 `ton fleet status` 看租约，来源归属可在桌面「采集器 → 节点与同步」里释放/接管；
只有主动同步的一端（漫游节点）需要在 `mirror/config.json` 里设置 `sync.initiator: true`。

## MCP 接入

桌面「设置 → MCP 接入」会按本机安装位置生成可复制的命令和配置。通用形式：

```bash
ton mcp serve
```

Claude Code：

```bash
claude mcp add ton -- ton mcp serve
```

Cursor / Claude Desktop（`mcpServers`）：

```json
{ "mcpServers": { "ton": { "command": "ton", "args": ["mcp", "serve"] } } }
```

Codex：

```toml
[mcp_servers.ton]
command = "ton"
args = ["mcp", "serve"]
```

Windows 若 `ton` 不在 `PATH`，用桌面显示的完整 `node.exe + cli.js` 路径；两台节点各自提供同一套工具。

## Linux 部署

Linux 遵循 XDG 目录：运行时和桌面二进制放 `~/.local/share/ton-app`，`~/.local/bin/ton` 与
`~/.local/bin/ton-desktop` 只放符号链接；配置在 `~/.ton/agent`，归档在 `~/Documents/ton-archive`。

```bash
./scripts/package-linux.sh --runtime-dir ~/.local/share/ton-app --desktop ~/.local/share/ton-app/ton-desktop
# 输出 dist/ton-linux-x64/ 和 dist/ton-linux-x64.tar.gz
```

`install.sh` 会在归档里发现 `ton-desktop` 时为它创建 `~/.local/bin/ton-desktop` 符号链接。
