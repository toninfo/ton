<details>
<summary><b>🌐 Language / 语言: 简体中文 ▾</b></summary>

- [简体中文](README.md)（默认）
- [English](README.en.md)

</details>

# ton

[产品站](https://ton.ren/) · [文档](packages/coding-agent/docs/index.md) · [Issues](https://github.com/toninfo/ton/issues) · [Releases](https://github.com/toninfo/ton/releases)

[![GitHub stars](https://img.shields.io/github/stars/toninfo/ton?style=social)](https://github.com/toninfo/ton/stargazers)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/toninfo/ton)](https://github.com/toninfo/ton/releases)

**本地优先、会自进化的个人 AI 助理。**

终端 / CLI 的 **Ton Agent** 处理文件、命令和编码；**Ton Desk** 里的 **Shui** 替你盯着工作、整理记忆、主动办事；笔记、微信、邮件、Obsidian 和编码 Agent 会话在本机归档、可检索。模型你来选，数据默认不上传云端。

![Ton / Shui](docs/images/ton-shui.png)

## 为什么是 ton

- **自进化**：身份、自述、偏好和记忆会从每日复盘、用户反馈中持续更新，不是写死的固定人设。
- **主动助理**：巡检微信、邮件、任务和告警，判断哪些值得打扰你；气泡、待办、一键审批，再把能办的交给工作 Agent。
- **本机知识库**：微信 / 邮箱 / Obsidian / 文档 / Claude Code、Codex、OpenCode 会话归档到本机，支持全文与语义检索。
- **多端同一个人**：TUI / CLI、Ton Desk 桌面应用和手机 PWA 共用同一套会话、记忆和助理能力。
- **可扩展**：Extensions、Skills、Prompt Templates、Themes、MCP；模型供应商和本地模型都能接。

## 安装

**Linux 是首推安装平台**（macOS 使用同一安装脚本；Windows 使用 PowerShell）。

```bash
curl -fsSL https://raw.githubusercontent.com/toninfo/ton/main/install.sh | bash
ton
```

```powershell
irm https://raw.githubusercontent.com/toninfo/ton/main/install.ps1 | iex
ton
```

### 从源码

需要 Node.js ≥ 22.19。

```bash
git clone https://github.com/toninfo/ton.git
cd ton
npm install --ignore-scripts
npm run build:offline
npm --prefix packages/coding-agent run build
node packages/coding-agent/dist/bundle/cli.js
```

## 快速开始

```bash
cd /path/to/project
ton
```

```bash
ton kb add ~/Notes
ton kb archive set /path/to/archive
ton kb archive sync wechat     # 或 email / obsidian / tencent-docs / all
ton kb search "关键词"
```

配置与索引在 `~/.ton/agent/`；项目扩展在 `.ton/`。更多见 [快速开始](packages/coding-agent/docs/quickstart.md) 和 [知识库](packages/coding-agent/docs/kb.md)。

## 名字约定

- **Ton Agent**：`ton` CLI/TUI 编码代理；`ton settings` 配置它。
- **Ton Desk**：常驻桌面应用，Shui 的工位；托盘、面板、气泡、定时、采集器。
- **Shui**：Ton Desk 里的主动助理。
- **Ton Web**：ton.ren 产品站。

## 仓库结构

| 路径 | 说明 |
|------|------|
| `packages/coding-agent/` | ton CLI / TUI、skills、会话、知识库、主动助理与桌面后端 |
| `packages/desktop/` | Ton Desk（Tauri） |
| `packages/ai/` 等 | agent 内核与工具链 |
| `docs/` | 产品线、路线图与设计文档 |

产品站：[ton.ren](https://ton.ren/)

更多：[知识库](packages/coding-agent/docs/kb.md) · [产品线](docs/PRODUCT_LINE.md) · [路线图](docs/ROADMAP.md) · [安全](SECURITY.md)

## 参与

- 遇到问题或有想法：开 [Issue](https://github.com/toninfo/ton/issues)
- 想看进展、提建议或分享用法：欢迎参与 [Discussions](https://github.com/toninfo/ton/discussions)（如已开启）
- 如果 ton 对你有帮助，欢迎点一个 **Star**，也欢迎把它分享给需要的人。

[MIT](LICENSE)

## 许可证

MIT License。详见 [LICENSE](LICENSE)。
