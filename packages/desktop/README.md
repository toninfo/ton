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

Windows 节点用便携目录运行，不要求管理员安装：

1. 在构建机执行 `ton-rebuild`，得到 `packages/coding-agent/dist/bundle`。
2. 把 `bundle/`、`packages/coding-agent/package.json`（版本信息）、Node 运行时（`node.exe` 及同目录 DLL）、`wechat-helper.exe` 放到同一个便携目录。
3. 在同一目录放 `ton-desktop.exe`（在 Windows 上用 `cargo build --release` 构建）。
4. 启动脚本设置 `TON_BIN=<便携目录>/app/dist/bundle/cli.js`，并把 Node 目录加入 `PATH`，然后运行
   `ton-desktop.exe --hidden`；把该脚本的快捷方式放进 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup` 即开机自启。
5. 归档同步用 cwRsync 时，`mirror/config.json` 的 `sync.rsync` 指向 `rsync.exe`；程序会优先使用同目录的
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
