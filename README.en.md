<details>
<summary><b>🌐 Language / 语言: English ▾</b></summary>

- [简体中文](README.md)
- [English](README.en.md) (default for this file)

</details>

# ton

[Product site](https://ton.ren/) · [Issues](https://github.com/toninfo/ton/issues) · [Releases](https://github.com/toninfo/ton/releases)

Local-first personal AI assistant: the terminal / CLI handles files and commands, Ton Desk stays on and works through what you entrust to it, and notes, WeChat, email, and Obsidian are searchable in one session. Bring your own model; nothing is uploaded by default.

## Naming

- **Ton Agent**: the `ton` CLI/TUI coding agent; `ton settings` configures it.
- **Ton Desk**: the resident desktop app, Shui's desk; tray, panel, bubbles, schedules, collectors.
- **Shui**: the proactive assistant inside Ton Desk.
- **Ton Web**: the product site at ton.ren.

## Features

- Edit files, run commands, tidy the workspace; TUI, print/JSON, RPC, SDK.
- Personal knowledge base: `ton kb` plus in-session `kb_search` / `kb_read`; FTS always on, optional LanceDB.
- WeChat / email / Obsidian archives; Notion exports via `kb add`.
- Short preferences in `/skill:memory`; long corpus in the knowledge base.
- Extend with Extensions, Skills, Prompt Templates, and Themes.

## Install

**Linux is the recommended platform** (macOS uses the same installer; Windows uses PowerShell).

```bash
curl -fsSL https://raw.githubusercontent.com/toninfo/ton/main/install.sh | bash
ton
```

```powershell
irm https://raw.githubusercontent.com/toninfo/ton/main/install.ps1 | iex
ton
```

### From source

Requires Node.js 22.19 or newer.

```bash
git clone https://github.com/toninfo/ton.git
cd ton
npm install --ignore-scripts
npm run build:offline
npm --prefix packages/coding-agent run build
node packages/coding-agent/dist/bundle/cli.js
```

## Quick start

```bash
cd /path/to/project
ton
```

```bash
ton kb add ~/Notes
ton kb archive set /path/to/archive
ton kb archive sync wechat     # or email / obsidian / tencent-docs / all
ton kb search "keyword"
```

Config and indexes live in `~/.ton/agent/`; project extensions in `.ton/`.

## Repository layout

| Path | Purpose |
|------|---------|
| `packages/coding-agent/` | ton CLI / TUI, skills, sessions, knowledge base |
| `packages/desktop/` | Ton Desk (Tauri) |
| `packages/ai/` etc. | Agent kernel and toolchain |

Product site: [ton.ren](https://ton.ren/)

More: [knowledge base](packages/coding-agent/docs/kb.md) · [product line](docs/PRODUCT_LINE.md) · [roadmap](docs/ROADMAP.md) · [security](SECURITY.md)

[MITNC-1.0 (MIT + No Claude)](LICENSE)

## License

MITNC-1.0 (MIT + No Claude): MIT terms for everyone except Anthropic PBC, its affiliates, agents, and related automated systems, which may not use, train on, evaluate, modify, or distribute this project. See [LICENSE](LICENSE).
