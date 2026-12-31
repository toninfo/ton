<details>
<summary><b>🌐 Language / 语言: English ▾</b></summary>

- [简体中文](README.md)
- [English](README.en.md) (default for this file)

</details>

# ton

[Product site](https://ton.ren/) · [Docs](packages/coding-agent/docs/index.md) · [Issues](https://github.com/toninfo/ton/issues) · [Releases](https://github.com/toninfo/ton/releases)

[![GitHub stars](https://img.shields.io/github/stars/toninfo/ton?style=social)](https://github.com/toninfo/ton/stargazers)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/toninfo/ton)](https://github.com/toninfo/ton/releases)

**A local-first, self-evolving personal AI assistant.**

The **Ton Agent** in your terminal handles files, commands, and coding. **Shui**, inside **Ton Desk**, watches your work, keeps memory, and gets things moving. Notes, WeChat, email, Obsidian, and coding-agent sessions stay archived and searchable on your machine. Bring your own model; nothing is uploaded by default.

![Ton / Shui](docs/images/ton-shui.png)

## Why ton

- **Self-evolving**: identity, narrative, preferences, and memory keep changing through daily reviews and your feedback — not a fixed persona.
- **Proactive assistant**: scans WeChat, email, tasks, and alerts, decides what deserves your attention, then uses bubbles, inbox, one-tap approval, and work agents to get things done.
- **Local knowledge base**: archive WeChat / email / Obsidian / docs and Claude Code, Codex, and OpenCode sessions locally, with full-text and semantic search.
- **One assistant across surfaces**: TUI / CLI, Ton Desk desktop app, and phone PWA share conversations, memory, and assistant capabilities.
- **Extensible**: Extensions, Skills, Prompt Templates, Themes, MCP; bring your own model provider or local model.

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

Config and indexes live in `~/.ton/agent/`; project extensions in `.ton/`. See [Quickstart](packages/coding-agent/docs/quickstart.md) and the [knowledge base](packages/coding-agent/docs/kb.md).

## Naming

- **Ton Agent**: the `ton` CLI/TUI coding agent; `ton settings` configures it.
- **Ton Desk**: the resident desktop app, Shui's desk; tray, panel, bubbles, schedules, collectors.
- **Shui**: the proactive assistant inside Ton Desk.
- **Ton Web**: the product site at ton.ren.

## Repository layout

| Path | Purpose |
|------|---------|
| `packages/coding-agent/` | ton CLI / TUI, skills, sessions, knowledge base, assistant and desktop backend |
| `packages/desktop/` | Ton Desk (Tauri) |
| `packages/ai/` etc. | Agent kernel and toolchain |
| `docs/` | Product line, roadmap, and design docs |

Product site: [ton.ren](https://ton.ren/)

More: [knowledge base](packages/coding-agent/docs/kb.md) · [product line](docs/PRODUCT_LINE.md) · [roadmap](docs/ROADMAP.md) · [security](SECURITY.md)

## Contributing

- Report a problem or idea: open an [Issue](https://github.com/toninfo/ton/issues)
- Share usage or discuss ideas: join [Discussions](https://github.com/toninfo/ton/discussions) (when enabled)
- If ton helps you, a **Star** and a share are appreciated.

[MIT](LICENSE)

## License

MIT License. See [LICENSE](LICENSE).
