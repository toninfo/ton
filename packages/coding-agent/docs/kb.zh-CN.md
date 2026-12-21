# 个人知识库

ton 在本机索引笔记与归档，不依赖 MCP。全文检索（FTS）常开；配置 embedding 后启用混合检索（优先 LanceDB ANN）。

中文文档；英文版见 [kb.md](./kb.md)。

## 快速开始

```bash
ton kb archive set ~/Documents/ton-archive
ton kb archive sync
ton kb add ~/Notes
ton kb search "关键词"
```

会话内工具：`kb_list`、`kb_search`、`kb_read`（以及 `/skill:kb`）。**Agent 只读索引，不调用采集器。**

## 命令

| 命令 | 说明 |
|---|---|
| `ton kb archive set <path>` | 设归档根；自动建 wechat/email/notion/obsidian/tencent-docs/git/agents |
| `ton kb archive sync [id\|all]` | 跑采集器（wechat/email/notion/obsidian/tencent-docs/git/claude-code/codex/opencode/agents） |
| `ton kb archive config <json>` | 写入 `kb/collectors.json`（邮箱/Notion/Obsidian/腾讯文档凭据） |
| `ton kb add <path> [--id name]` | 附加目录（原路径索引，不搬家） |
| `ton kb rm <id\|path>` | 卸载根并删除索引行 |
| `ton kb status` | 根列表、文档数、`fts`/`hybrid`、向量后端 |
| `ton kb reindex [id\|path]` | 增量重扫 |
| `ton kb search <query>` | CLI 检索（与工具同引擎） |
| `ton kb embedding set …` | 远程 OpenAI 兼容 embeddings |
| `ton kb embedding local [--model] [--force]` | 本机 Ollama（资源够才启用） |
| `ton kb embedding clear` | 回到纯 FTS |

配置与索引：`~/.ton/agent/kb/`。

采集器负责把源头写入归档根；附加目录（笔记 / Notion 导出 / Obsidian vault）用 `ton kb add`。

### Agent 记忆与会话摘要

Settings → 知识库 → Agent 记忆 可启用 **Claude Code / Codex / OpenCode**（不含 Cursor，也不复制 Cursor 数据）。每台机器只采集本机数据，写入 `<归档根>/agents/<agent>/`，再挂载为 `archive-agents` KB 根：

- 长期记忆：`CLAUDE.md`、`AGENTS.md`、项目规则、Claude memory 文件、OpenCode `role.md` 等副本
- 会话摘要：`sessions/<id>.md`（只保留用户请求、助手结论、涉及文件；不索引原始全文，常见凭证会被脱敏）
- 最近活跃：`kb/agents/recent-*.json`，供 Shui 对话/任务上下文与 MCP 工具 `agent_sessions_recent` 使用

配置在 `kb/agents.json`；增量 offset 与最近索引在 `kb/agents/`。`ton kb archive sync claude-code|codex|opencode|agents` 可手动同步；后台采集器开启后会按 `enabled` 自动同步。

## 项目级根

可选 `./.ton/kb.yml`（仅当前会话，不写全局配置）：

```yaml
roots:
  - path: ./docs
    id: project-docs
```

## 可索引格式

Markdown/文本，以及 **PDF**、**DOCX**、**邮件**（`.eml` / Maildir）。

微信采集结果布局（`<归档根>/wechat`）：

```text
wechat/dm/<session>/text/*.md
wechat/group/<session>/text/*.md
```

全部采集结果只写在归档根下：`wechat/`、`email/`、`notion/`、`obsidian/`、`tencent-docs/`、`git/<name>/`。

- 邮件：IMAP，`email` 为账号数组（`host` / `user` / `passwordEnv` / `name` / `folders`），每个账号归档到 `email/<名称>/`
- Notion：`TON_NOTION_TOKEN`，`pageIds` 可配多个页面
- Obsidian：`obsidian.vaults: [{ "path": "…", "name": "…" }]`，每个库归档到 `obsidian/<名称>/`
- 腾讯文档：`TON_TENCENT_DOCS_*`
- Git：`git.repos: [{ "url": "…" }]` 或 `[{ "path": "…" }]`

### `kb_read` 行为

- 明文：仅当 **realpath** 落在某 KB root 内才直读磁盘（挡 symlink 逃逸）。
- PDF/DOCX/邮件：读**已抽取的索引正文**（或在 root 内现场抽取），不要当二进制 UTF-8 读。

### 会话 watch

交互会话启动时 catch-up，并对根目录 `fs.watch`（防抖）。同一进程内 `ton kb add/rm` 或采集器写入后会触发 watch 重挂。

## Embedding / hybrid

- 默认 `mode=fts`（SQLite FTS5）。
- 远程：`ton kb embedding set …` 后 `ton kb reindex`。
- 本地：内存/磁盘门槛 + PATH 上有 [Ollama](https://ollama.com) 时，可 `ton kb embedding local` 或让 catch-up 自动尝试。

向量存储优先 `~/.ton/agent/kb/lancedb/`；原生包不可用时回退 sqlite `docs_vec`。`ton kb status` 显示 `vec=lancedb|sqlite|none`。
