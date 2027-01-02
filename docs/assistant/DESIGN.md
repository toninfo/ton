# 主动助理设计

## 1. 目标

把「主动看一眼、判断要不要打扰、被打扰后能逐条处置」做成 ton 的一项常驻能力，而不是一次性脚本。

三条基本约束决定了整个设计：

1. **不能频繁调用模型。** 15 分钟一轮，一天 96 轮；每轮都进 agent loop 既慢又贵。所以探测用代码，只有出现候选时才调一次廉价模型做判断。
2. **判断必须可解释。** 用户会问「为什么这轮没报」。所有候选的产生、过滤、决策都要落库。
3. **提醒要能闭环。** 报完之后，用户回复微信、处理禅道，事项要自己消失，不能靠手动勾选。

## 2. 架构

```text
┌─────────────────────────────┐
│ 桌面端 (Tauri, 常驻)         │
│ timer 15min · tray · window │
└──────────┬──────────────────┘
           │ spawn + stdout JSON
           ▼
┌─────────────────────────────┐
│ ton CLI  ton assistant tick │
│                             │
│ sources ──► triage ──► policy ──► state.db
│ (代码)      (模型)     (代码)      (唯一写者)
└──────────┬──────────────────┘
           │ 只读
     ┌─────┴───────────┬──────────────────┐
     ▼                 ▼                  ▼
 契约 MCP 服务器     禅道 MCP            ton-kb
 ton_assistant_items  get_my_*           归档索引
 如 spc-knowledge     内置适配器          无需 MCP
```

数据源不写配置：tick 读 `mcp.json`，按工具签名自动发现（[CONTRACT.md](./CONTRACT.md) §1）。ton 自己的健康事项与今日摘要作为内部 `ton` / `system` 流，与外部来源走同一套合并、关闭和策略。详见 [PROBES.md](./PROBES.md)。

职责边界：

- **ton CLI**：探测、判断、状态、动作执行。是 `state.db` 的唯一写者。
- **桌面端**：定时、托盘、窗口、按键。不解析业务规则，不写库；它只做「到点了去问一次」和「把答案画出来」。
- **TUI**：通过同一套 CLI 命令读写（`/inbox`、`ack`），与桌面端共享状态。

这样拆的好处：桌面端崩了不影响数据；换掉桌面壳（虽然短期不会）不影响核心；核心可以单独在 cron/CI 里跑。

## 3. 目录与文件

```text
packages/coding-agent/src/extensions/assistant/
  paths.ts        路径解析（~/.ton/agent/assistant）
  db.ts           node:sqlite 打开/迁移/WAL
  store.ts        事项 CRUD、状态迁移、事件与游标
  settings.ts     settings.json / identity.md / profile 读写与默认值合并
  service.ts      静默、冷却、上限、时段（被 tick 调用）
  tick.ts         一轮探测 → triage → 策略 → 落库的主流程
  sources/
    index.ts      合并、排序与系统快照
    discover.ts   零配置发现、mtime 缓存、并行探测
    contract.ts   `ton_assistant_items` 校验/归一化与 resolve 回写
    zentao.ts     禅道 MCP 适配器
    kb.ts         ton 本地归档索引适配器
  archive-sync.ts 后台触发 `ton kb archive sync enabled`，给本地 kb 保温
  daily-brief.ts  每日简报：任务/待办/待回执汇总、morning/evening 窗口与渲染、Shui 工具
  daily-brief-delivery.ts 简报投递：写入 Shui 对话、按日游标去重、失败降级
  chase.ts        替你追单：待回执（owes_me）等待窗口、微信回复核对、催办文案与内部邮件催办、Shui 工具
  mcp.ts          MCP 客户端与工具结果解析
  triage.ts       一次性 pi AgentSession + 结构化提交 + 校验 + 降级
  shui-task-agent.ts 一次性（内存会话）AgentSession runner：triage / 草稿 / 画像抽取
  actions.ts      reply_draft / open_zentao / open
  profile/        identity.md（人设）+ 用户画像（分析、合并、注入、每日触发）
  cli.ts          `ton assistant ...` 参数解析与输出
  cli.lazy.ts     懒加载入口
  mock.ts         从 fixture 生成候选（桌面端联调用）
  view.ts         人类可读输出
  time.ts         本地日界、HH:mm、时长解析

packages/desktop/
  src-tauri/src/main.rs       tray / 插件 / 启动参数
  src-tauri/src/scheduler.rs  按自适应周期（空闲 15 分钟 / 运行中 5 分钟）循环、子进程、超时
  src-tauri/src/bubble.rs / panel.rs / position.rs / platform.rs
  ui/                         Bubble + Panel 前端（无构建步骤）

~/.ton/agent/assistant/
  settings.json
  identity.md     Shui 的人设（背景/性格/语气/边界），注入所有 Shui prompt
  profile/        用户画像：profile.json / profile.md / history/ / state.json
  prefs.md        旧版提醒偏好（仅迁移与回退，UI 不再展示）
  state.db
```

不新建 workspace package，沿用 kb 的做法：核心放 `packages/coding-agent/src/extensions/assistant/`，`main.ts` 早期分发 `assistant`，`cli.lazy.ts` 懒加载。桌面端是独立目录，不参与 npm workspaces 的发布。

## 4. 数据模型

`node:sqlite`（`DatabaseSync`），WAL 模式，`busy_timeout=5000`。

```sql
PRAGMA journal_mode=WAL;

CREATE TABLE IF NOT EXISTS items (
  id            TEXT PRIMARY KEY,          -- itm_<ulid>
  server        TEXT NOT NULL,             -- MCP 服务器名 / ton-kb / ton
  stream        TEXT NOT NULL,             -- 数据源声明的流（wechat/mail/bug/...）
  item_key      TEXT NOT NULL,             -- 契约 id、禅道 id 或 kb 路径键；生命周期内稳定
  title         TEXT NOT NULL,
  why           TEXT NOT NULL,             -- 一句话解释为什么找你
  context       TEXT,
  urgency       TEXT NOT NULL DEFAULT 'P2',-- P0..P3
  state         TEXT NOT NULL DEFAULT 'new',
  suggested     TEXT,                      -- draft_reply | open | none
  payload       TEXT NOT NULL,             -- 源数据快照 JSON（reply/doc/refs/attrs）
  first_seen_at TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  reported_at   TEXT,
  notified_at   TEXT,
  snooze_until  TEXT,
  muted_until   TEXT,
  closed_at     TEXT,
  close_reason  TEXT,
  batch_id      TEXT                       -- 最近一次推送所在的批次
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_items_server_stream_key ON items(server, stream, item_key);
CREATE INDEX IF NOT EXISTS idx_items_state ON items(state, urgency);

CREATE TABLE IF NOT EXISTS runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  trigger     TEXT NOT NULL,               -- timer | manual | tui | desktop
  probes      TEXT,                        -- JSON: 每源 ok/候选数/耗时
  candidates  INTEGER NOT NULL DEFAULT 0,
  model_calls INTEGER NOT NULL DEFAULT 0,
  decision    TEXT,                        -- report | silent
  reason      TEXT,
  batch_id    TEXT,
  error       TEXT,
  truncated   INTEGER NOT NULL DEFAULT 0,
  fallback    INTEGER NOT NULL DEFAULT 0,
  exit_code   INTEGER
);

CREATE TABLE IF NOT EXISTS cursors (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ts      TEXT NOT NULL,
  run_id  INTEGER,
  item_id TEXT,
  actor   TEXT NOT NULL,                   -- system | model | user | desktop | agent
  action  TEXT NOT NULL,                   -- created | reported | ack | mute | done | delete | activity_hide | probe_error
  detail  TEXT,
  hidden  INTEGER NOT NULL DEFAULT 0       -- 动态页删除：1 表示用户已从动态流隐藏（schema v2）
);

CREATE INDEX IF NOT EXISTS idx_events_item ON events(item_id, id);
CREATE INDEX IF NOT EXISTS idx_events_run ON events(run_id);
```

schema 版本为 3：v2 给 `events` 加 `hidden`；v3 把 items 的身份从 `(fp, anchor)` 换成 `(server, stream, item_key)`，旧行 `kind` 改名 `stream`、`fp#anchor` 填入 `item_key`，归到人工服务器 `legacy` 下，仍打开的旧行统一以 `migrated` 关闭（没有数据源会报 `legacy`，所以新逻辑不会再碰它们）。历史保留，不会因为升级重建卡片。

保留策略：`items` 中 `done/expired/dropped` 超过 30 天清理；`runs` 保留 30 天；`events` 保留 90 天。

用户删除的事项是 `state='deleted'` 的墓碑，**不进清理**：它只有一行，长期留着才能让 `(server, stream, item_key)` 去重不再重建同一张卡。来源状态/截止时间变化不会换身份，因此同一件事的新进展仍会原位更新或重新打开。动态页删除只置 `events.hidden=1`，事件本身跟着 90 天保留期走。

## 5. 状态机

```text
              ┌──────── triage 决定不打扰 ──► ignored（留在待办，不弹气泡）
new ──────────┼────────► reported ──┬──► working ──► done
 │                                  ├──► later ──(到期)──► reported
 │                                  ├──► muted ──(到期)──► reported
 │                                  └──► done (自动闭环)
 └────────────────────────────────► expired (7 天无变化)
```

| 状态 | 含义 | 进入条件 |
|---|---|---|
| `new` | 本轮新建，等待 triage | 数据源产出候选 |
| `ignored` | triage 判定现在不用打扰 | 候选未被判官选中；留在待办的低优先分组，不弹气泡 |
| `dropped` | 旧版本 triage 拒绝后的关闭态 | 仅历史数据；新流程不再写入 |
| `reported` | 已推送或在待办 | triage 接受且 policy 放行 |
| `working` | 用户点了「马上做」 | 桌面端 ack `--state working` |
| `later` | 「知道了」，暂时压住 | `snooze_until = now + 2h` |
| `muted` | 「别再说了」 | `muted_until = now + 3d` |
| `done` | 已闭环 | 用户操作 或 自动闭环 |
| `expired` | 长期无变化 | 7 天未闭环 |
| `deleted` | 墓碑：用户删掉了卡片 | 列表里删除；`ack`/`note` 等写操作均拒绝 |

补齐规则：

- 禅道候选（bug / task / todo / story）全部是 `direct`：来源返回的已经是指派给用户的工作（story 通过 `get_products` → `get_products_productID_stories(assignedtome)`），`wait` 表示「未开始」而不是「在等别人」。它们插入时直接进入 `reported`，不经过 triage，避免被模型以「没有截止 / 没有点名」静默丢弃；静默时段、每日上限与最小间隔仍由策略层执行。story 只提醒，不自动拆任务。
- `later` 到期：若源事项仍成立 → `reported`（重新提醒一次），若已消失 → `done`。
- `muted` 到期：若源事项仍成立 → `reported`，若消失 → `done`。静默只暂停气泡，条目始终留在待办；三天后恢复提醒节奏。
- 同一 `(server, stream, item_key)` 的内容更新（`observed_at` 前进）原位更新，不新建卡片；条目被关闭后再次出现且 `observed_at` 前进时按 `reopened` 重新入库，受全局静默时段和每日上限约束。
- 重新打开按全新一次发生处理：上一次遗留的 `needs_answer` / `needs_approval` 标记随关闭或 `reopen` 清空，派发次数、代理回写状态和“运行中”判断只看本次 `reopen` 之后的事件；旧代理在关闭后的迟到回写不会给已关闭的卡片打上待回复/待确认标记，也不会阻止新一次自动处理。
- 显式任务（来源标记 `direct`，如用户/ton 建的 memory 任务）不经过 triage，但仍遵守 `remind.before_hours`：窗口未开时停在 `new`、不进收件盒也不弹气泡；窗口打开后直接进入 `reported` 并提醒。日期型 `due_at`（`YYYY-MM-DD`）按当天 23:59 计算同 `parseDue`。
- 被 triage 静默（`ignored`）的条目如果带 `due_at`，到期时自动重新浮现一次（同一截止时间只一次，记 `due_resurface` 事件）：显式任务直接回到 `reported`，其余重新送 triage 一次；截止时间改动后可再次浮现。到期复现会清掉旧的 `notified_at`，避免上一次提醒的冷却/重复间隔吞掉这次到期提醒；`remind.every_hours` 仍控制已提醒事项的重复间隔。事项卡片 `why` 里的截止时间与判定窗口一致，日期型 `due_at` 显示为当天 23:59。

## 6. 身份与关闭

条目身份是 `(server, stream, item_key)`：`server` 是 MCP 服务器名或 `ton-kb` / `ton`，`stream` 是数据源声明的流，`item_key` 是数据源给出的稳定 id。没有内容指纹，也没有 anchor：标题、正文、截止时间变化都不换身份，`observed_at` 前进只触发重新判断。

| 来源 | item_key | 说明 |
|---|---|---|
| 契约服务器 | `items[].id` | 由数据源保证生命周期内稳定（契约 §4.4） |
| 禅道 | bug / task / todo / story 的 id | 关闭或从列表消失即闭环 |
| ton-kb | `<root_id>:<path>` | 文件 mtime 作为 observed_at |
| 系统 | `system:probe:<server>` / `system:auth:<server>` | ton 自己生成 |

关闭只按 [CONTRACT.md](./CONTRACT.md) §4.3：快照 `ok=true` 且非 skipped，对应 stream 的 `scope.complete` 与 `scope.fresh` 同时为 true，而 `item_key` 不在本次 `items` 中；或 `expires_at` 已过。任一条件不满足一律保活，不做推断。服务器从 `mcp.json` 删除或连接失败时，其名下条目全部保活，面板显示「未连接」。

关闭判定按服务器和 stream 隔离；契约不做跨服务器去重——同一件事被两个服务器各报一次就会得到两张卡，应由数据源避免。`ton` 的 `system` 流走同一套规则，关闭原因分别为 `recovered` / `expired`。

用户关闭的回写走契约 §14：`ack --state done` → `ton_assistant_resolve(done)`，「不是我的事」→ `cancel`，`expires_at` 到期 → `cancel`。来源没有该工具时只在本地关闭（界面也不显示「不是我的事」，避免按了没有效果）；回写失败不影响本地结果。旧的 `closeOnDone` 开关、`create_todo` 动作与 `doing`+P1 降级都已删除：记忆过期由数据源用 `expires_at` 表达，并在收到 `cancel` 时自行取消。

## 7. 策略层（代码，不让模型决定）

triage 的候选把 `due_at` 按本地时间展示（不传 UTC 原文），要求 why 使用绝对日期、不写「今天/刚刚」这类会过期的说法。

模型只回答「这些候选里哪些值得现在打扰」。没被选中的候选不会被关闭，而是进入 `ignored`：仍留在待办（低优先分组），只是不弹气泡；用户可以手动「转为待办」。以下规则由代码执行，模型无权绕过（P0 除外）：

| 参数 | 默认 | 说明 |
|---|---|---|
| 自适应周期 | 15 / 5 分钟 | 空闲 15 分钟、有任务运行时自动缩短到 5 分钟；实际加 0–5 分钟抖动 |
| `quietHours` | 23:00–07:30 | 静默时段，P0 例外 |
| `dailyCap` | 200 | 每天最多推送的事项数，0 表示不封顶，P0 不计入 |
| `cooldownHours` | 24 | 同一 item 已报未处置，24h 内不再重复弹（`ton/notify` 一次性通知不受此规则重复提醒） |
| `minGapMinutes` | 15 | 两次气泡最小间隔，期间的批次合并 |
| `snoozeHours` | 2 | 「知道了」 |
| `muteDays` | 3 | 「别再说了」 |
| `maxCardsPerWindow` | 3 | 单窗最多卡片数，超出进待办 |

完整键与默认值见 `SETTINGS.md`（由 `defaultSettings()` 生成，`npm run check` 会拦截漂移）。下表只列策略层直接消费的参数。

每日上限的计数口径：`notified_at` 落在当天且 `urgency != P0` 的 item 数。用 `notified_at` 而不是 `reported_at`，是为了让「生成了但没真正弹出来」的条目不占额度。

静默时段处理：非 P0 候选入库后保持 `new`，不在静默时段调模型；早上第一轮再进入 triage。P0 不受静默时段限制，当轮照常判断与推送。

### 离机提醒

- 触发：桌面端发现 `locked`（锁屏）或 `idle`（超过 `desktop.idleMinutes` 没输入）。全屏但人在电脑前不触发；暂停不产生批次，自然不会发。
- 行为：不再执行用户配置的命令，也不再有离机通知设置项。桌面端把本批 items 格式化后调用 `ton assistant chat notice --text ...`，由 Shui 在直接对话里发一条消息。
- 手机端：已配对的 iPhone PWA 通过现有聊天 Web Push 收到锁屏通知；不需要单独的推送配置。
- 语义：气泡锁定/空闲抑制不变；消息发送失败只记桌面日志，不阻塞 tick。

### 每日简报

- 触发：`settings.briefing` 默认关闭（`enabled: true` 开启，`morning` 默认 08:30、`evening` 默认 21:00）。tick 管线在 `notify` 之后检查当前本地时间：每个周期从配置时间起 4 小时内视为到期（`evening` 不超过当日 24:00），并用 `briefing_sent_<period>` 游标记录已发送的本地日期 `YYYY-MM-DD`，同一天同周期只发一次；暂停、禁用、备机跳过时不会发送也不会写游标。
- 内容（确定性生成，不调模型）：`morning` 列出今天到期/已逾期任务（任务库里显式任务：排除微信判官自动摘取且无优先级/方向的条目与 `needs_action=false` 条目）、等你拍板或回答的事项（收件盒 `needs_approval`/`needs_answer` 与未回答的对话提问，按事项去重，提问原文优先）、待回执（`direction=owes_me` 任务与今天内到期的 `回访-*` 任务）；`evening` 列出今天完成的任务（含 outcome）和非 `ton-kb` 的助手办结事项，再列出还没收尾的到期任务、待拍板/回答与待回执。待回执任务带「等谁 · 已等多久」，微信私聊里对方已回复时标注「对方可能已回复」。没有内容时发一条简短空简报确认。
- 投递：用 `postShuiNotice` 写入 Shui 直接对话（`chat.json`），桌面和手机端按普通 Shui 消息显示/推送；同时写 `briefing` 事件（`period`/`date`/`counts`/`message_id`），失败记 `tick_stage_error` 并把该轮标为 degraded（下一轮重试）。
- 手动与对话内：`ton assistant brief [morning|evening] [--now <iso>] [--send] [--json]` 预览或主动发送（`--send` 写入游标避免同周期定时重复）；主对话工具 `shui_daily_brief` 只读生成同类简报，提示词要求被问「今天有什么要看的 / 今天收尾没」时使用。

### 待回执与追单（替你追单）

- 任务标记：任务库里 `direction=owes_me` 的活跃任务是「我在等对方回复/交付」。用 `shui_task_add`（或 `ton task add --direction owes_me`）登记时填 `peer=对方`、可选的 `due=期望回复时间`；`shui_task_list` 可按 `direction` 筛选并在输出里显示 `direction=`/`peer=`。
- 提醒窗口：有 `due` 时窗口在 `due - remind_before_hours` 打开（不填 `remind_before_hours` 则到 `due` 才提醒，日期型 `due` 按当天 23:59）；没有 `due` 时在登记后 `remind_before_hours`（不填默认 24 小时）打开。窗口打开前不产生助手事项；打开后作为显式任务直接进收件盒/气泡（`direct`），提醒文案写明等谁、已等多久，以及微信归档里对方是否已回复；之后沿用 `remind_every_hours`/冷却间隔，用户在收件盒或气泡标为已处理会关闭对应任务。自动处理「马上做」会看到追单专用提示（核对回复、已解决则 `ton task done` 关任务，未回复则取草稿/发内部催办邮件）。
- 回复核对：`createChaseReplyChecker` 只读打开微信归档索引，按 `peer`（或任务的 `session`）匹配私聊会话，查任务登记时间之后对方发来的消息（忽略本人与 `图片OCR`）；有则记为 `replied` 并带时间和摘要，否则 `waiting`，匹配不到会话或没有归档时为 `unknown`。只读本地，不发送任何微信消息。以任务登记时间为准。
- 追单入口：`ton assistant chase list [--json]` 列出待回执（等谁、已等、约定/逾期、回复核对、已催办次数）；`ton assistant chase draft <id> [--json]` 生成可直接复制的催办文案（按 `people-aliases.yaml` 用尊称，内部邮箱通道为「您好：」问候）；`ton assistant chase send <id> [--to <邮箱>] [--json]` 只对公司内部邮箱（`@opennews.com.cn` 及子域）通过 `ton assistant mail send` 通道发一封跟进邮件，收件人取 `peer`/任务文本里的邮箱或 `--to`。发送前拒绝：对方已回复（`already-replied`）、无内部邮箱（`no-email`）、外部地址（`external-recipient`）、同一任务 24 小时内已催过（`cooldown`）、邮件防重复（`duplicate`）；成功后在任务正文追加「已催办（邮件 …）」备注并把记录写入 `assistant/chase-journal.jsonl`（`schema`/`at`/`task_id`/`ok`/`channel`/`to`/`subject`/`message_id`/`reason`，`600` 权限）。微信等不能代发的渠道只给文案。
- 主对话：只读工具 `shui_chase_list` 返回待回执列表、回复核对和催办文案；提示词要求把「等 X 回复/交付」登记为 `direction=owes_me`，被问「谁还没回我 / 帮谁追一下」时用工具，内部催办交给工作 Agent 运行 `ton assistant chase send`。只读策略放行 `ton assistant chase list|draft`，`send` 需要审批。

### 手机端助理介绍与最新自述

点击手机端顶栏头像或消息头像打开助理介绍页：展示当前形象、姓名、岗位和 `self.intro` 简介，下方是自述时间轴（默认每页 5 条，可加载更早），每条支持与 PC 端相同的点赞（可重复）和留言回复（后台生成 Shui 的回复），缩略图走 `/api/profile/moment-image`。接口为 `/api/profile`、`/api/profile/image`、`/api/profile/moments`、`/api/profile/moment/like`、`/api/profile/moment/reply`，`WEB_API_VERSION` 已升到 2；聊天/介绍页可见时使用 Screen Wake Lock 保持常亮（支持的系统）。自述是形象日记式的非事实记录：手机端介绍页和桌面端概况时间轴都显示「非事实自述」说明，桌面「Shui 此刻」状态条的自述行带非事实提示；生成时最近三条 activity 连续出现同一短语（≥4 字）会提示换场景/话题，仍复读最近条目或短语时自动重试一次。

### 自动降级

用户不需要点「判断错了」；同一个来源反复被静默或删除时，ton 自己降低它的打扰级别：

- 信号：近 7 天同一 `(server, stream)` 的 `notified` 次数，以及负面动作（`muted`、删除、`not_mine`）。
- 触发：`notified >= 4`、负面动作 `>= 3`、负面占比 `>= 50%`。
- 效果：新候选直接进入 `ignored`（待办底部「低优先」分组），不调 triage、不弹气泡；P0 不受影响。写一条 `downranked` 事件，`ton assistant stats --json` 的 `downranked` 字段可见。
- 恢复：规则按滚动窗口重算，负面事件 7 天后移出窗口，来源自动恢复正常。没有配置项。

跨机：`state.db`、`schedule/state.db` 与日志都在本机 `~/.ton/agent` 下，不同步。两台机器都运行 Ton Desk 时各自探测、各自提醒，确认与静默也只影响本机；`schedule` 任务只在创建它的机器上执行。`status.machine` / `doctor.machine` 返回主机名，用于区分通知来自哪台机器。

## 8. CLI 契约

```text
ton assistant tick [--json] [--mock <file>] [--now <iso>] [--force] [--trigger <name>]
ton assistant inbox [--json] [--all] [--history [--limit <n>] [--offset <n>]]
ton assistant ack <id...> [--state later|muted|done|working] [--for <duration>] [--reason <text>]
ton assistant act <id> [--action reply_draft|open_zentao|open] [--hint <text>]
ton assistant mail accounts|verify|sent                                  （发信账号、连接自检、近期发送记录）
ton assistant mail send --to <a,b> --subject <text> --body <text> [--item <id>] [--dedupe-key <key>] [--reply] [--in-reply-to <message-id>] [--reason <text>] [--json]   （自主发内部提醒/同步邮件，自动防重复；--reply 用于正常邮件回复）
ton assistant retry <id> [--json]
ton assistant flow <id> [--limit <n>] [--json]
ton assistant approve <id> [--json]
ton assistant reject <id> [--reason <text>] [--json]
ton assistant activity [--limit <n>] [--before <event_id>] [--kind agent|draft] [--trigger auto|manual] [--hours <n>] [--query <text>] [--json]
ton assistant trace <id> [--tail <n>] [--json]
ton assistant runs [--limit <n>] [--offset <n>] [--all] [--json]
ton assistant note <id> --status progress|done|blocked|failed|verifying|waiting_user --message <text> [--evidence <text>] [--approval] [--json]
ton assistant answer <id> --text <回答>
ton assistant logs <id> [--lines <n>]
ton assistant notify --title <text> --body <text> [--context <text>] [--urgency P0|P1|P2|P3] [--bubble] [--json]
ton assistant suppress list|rm <id>
ton assistant beat <id>
ton assistant dismiss <id> [--json]
ton assistant delete <item|activity|run> <id...> [--actor user|desktop|tui] [--json]
ton assistant status [--json]
ton assistant contract check [<server>] [--json]
ton assistant contract --schema [items|resolve]
ton assistant trace <id> [--json]
ton assistant stats [--days <n>] [--json]
ton assistant pause --for <1h|today|tomorrow|duration>
ton assistant resume
ton assistant identity [show] | identity set --text <text>|--file <path> | identity reset
ton assistant profile [show] | status | analyze [--full] [--detach] [--json]
ton assistant profile history | rollback <id> | pause | resume
ton assistant settings [--json]
ton assistant chat [history] [--limit <n>] [--before <id>] | search --query <text> [--limit <n>] | send --text <text> [--attach <id>]... | upload --name <file> [--file <path>] [--mime <mime>] | clear [--json]
ton assistant followup [list [--all]] | next [--job <id>] [--after-minutes <n>] [--at <iso>] [--note <text>] [--json]
ton assistant brief [morning|evening] [--now <iso>] [--send] [--json]
ton assistant chase [list | draft <id> | send <id> [--to <email>]] [--now <iso>] [--json]
ton assistant settings set key=value ...
ton assistant doctor [--json]
```

通用约定：

- 人类模式输出简短中文；`--json` 输出单行 JSON（或 JSONL 事件），stdout 只放协议数据，日志走 stderr。
- `duration` 支持 `30m` / `2h` / `3d` / `today` / `tomorrow`。
- 幂等：`ack` 对同一 id 重复执行不报错。
- 退出码：`0` 正常；`2` 降级（部分数据源失败，但仍产出了结果）；`1` 致命错误（DB 打不开、配置非法）；`3` 被暂停/静默时段跳过（`tick` 专用，桌面端据此不弹窗）。

### 直接对话（pi AgentSession）

- Shui 的日常对话直接运行在 pi 的 `AgentSession` 上（`shui-agent.ts`），不再使用一次性的 JSON 分类模型；对话里的实际操作通过 `shui_delegate_task` 交给配置的工作 Agent（Claude Code/Codex/Ton 等）执行，Shui 负责理解、记忆、知识检索、调度和汇报。
- 主会话长期保存在 `assistant/shui-session.jsonl`（权限 `600`），开启自动压缩；文件超过 4 MB 自动归档到 `assistant/sessions-archive/` 后重建，首次创建时导入最近聊天记录，其它入口写入聊天的新消息（事项提问/结果、离机通知等）会在下一轮同步进会话。
- 工具边界：Shui 主对话直接可用 `read/grep/find/ls`（快速读取本地文件/附件/技能说明）以及自己的状态、知识库、任务、定时、形象工具；不再直接持有 `bash/edit/write`。同时接入与其他 Agent 共享的 MCP 与 skills：`shui-mcp.ts` 合并 Claude Code 的 `mcpServers`（跳过 `disabledMcpServers`）与 `~/.ton/agent/mcp.json`，排除 nextcloud/penpot/silentis/context7/prometheus，并确保内置 `ton-knowledge`（含 ton 知识库、Jenkins、zentao 等），MCP 工具通过 `codemode` 调用；skills 通过 `additionalSkillPaths` 加载 `settings.skillRoots`（本机指向共享 `/home/work/github/skills`）或回退到 `~/.claude/skills` 等共享目录。只读查询尽量由 Shui 自己用 MCP/skills 完成；MCP 写工具会被 `shui-mcp.ts` 的 guard 拦截并提示走 `shui_delegate_task`，运行 Python/脚本、登录服务器、写代码、改文件/配置、跑测试、发布、改数据库、发邮件等写操作和实际操作交给用户配置的工作 Agent（Claude Code/Codex/Ton 等）；工具参数要求写清目标、背景、主机/路径、约束和验收要求。`shui_read_state` 返回自身状态及助理收件盒 `pending_items`，问「现在有什么要处理的」无需再查数据库；旧的 shell/Python/SQLite 只读策略与审批机制仍保留用于策略测试和兼容。
- 委派时限与失败可见：`shui_delegate_task` 由后台独立 worker 执行，默认最多等待 60 分钟（3600 秒），`timeout_minutes` 默认 60、上限 60，不受本轮对话时限截断；后台任务记录按 `timeout_seconds + 2 分钟` 判定过期，工作 Agent 超时会返回超时原因和中断前输出。委托 prompt 要求工作 Agent 遇到需要长时间等待的外部任务（Jenkins 排队/构建、部署、长跑测试等）不要挂着等或循环轮询到超时，先汇报当前状态和后续查看方式后结束，由主对话安排回访。对话回合超时或异常时不会丢用户消息，仍把用户消息和「这次没处理完：<原因>」的失败回复写入对话记录，且失败回合不触发反馈/会话复盘。
- 承诺回访闭环：`shui_followup` 把「稍后/等完成/有结果再报你」落实为一次性 `ton schedule` 回访任务（`executor=ton`、`one_shot`、默认 30 分钟后，可传 `at` 或 `after_minutes`），提示词带原话、背景和最近对话，要求到时先查最新对话避免重复，再实际核实并用 `ton assistant chat notice` 把结果发到对话。回访最多执行两次（`MAX_FOLLOWUP_ATTEMPTS=2`，由代码封顶）：第 1 次仍未完成时，执行代理运行 `ton assistant followup next --after-minutes <n> --note '<最新进展>'`（或 `--job <id>`，也读取调度器注入的 `TON_SCHEDULE_JOB_ID`），由它从当前任务提示词解析原话/背景/目标并生成第 2 次回访提示词（把 `--note` 记为「上次回访时记录的最新进展」，不再要求再排下一次，且不会把仍在运行的第 1 次任务误判成重复）；第 2 次任务再调用 `followup next` 时直接返回 `max-attempts` 并记入 `promise-followups.jsonl`（`capped: true`），不会再建第 3 个任务。`ton assistant followup list [--all]` 可查看各回访任务与第几次。主对话提示要求在口头承诺的同一轮调用 `shui_followup`；如果回复里出现「等…再报你 / 稍后告诉你 / 有结果通知你」等延后汇报承诺但本轮没有调用 `shui_followup` 或 `shui_schedule_task`，对话层确定性兜底自动创建同样的回访任务（记入 `assistant/promise-followups.jsonl`），避免只在口头上承诺。同一承诺已有尚未执行的待办回访任务时直接复用（记为 `deduped`），不重复叠加任务；待回访执行（一次性任务停用）后再次承诺才会新建。
- Shui 自己的状态工具无需审批：`shui_read_state`（自身/长期记忆/最近对话）、`shui_update_mood`（更新心情/自述并可按需安排稍后自述，带自述防复读重试）、`shui_update_self`（主对话/每日复盘/反馈微复盘都可更新完整自我模型、长期目标 goals 和 identity，固定身份事实由代码校验不可改）、`shui_schedule_moment`（安排稍后写新自述）、`shui_remember`（长期记忆）、`shui_look`（想换造型/更新形象时或对方要求时更新形象照和此刻照片）。主对话还有 `shui_task_add` / `shui_task_list` 直接登记/查询任务库（支持 `direction=owes_me` 待回执任务与按 `direction` 筛选），`shui_schedule_task` 按 `at`（一次性 ISO 时间）或 `cron` 自动创建 `ton schedule` 任务（一次性任务提示执行代理完成后自行 disable），`shui_followup` 安排核对承诺的一次性回访，`shui_daily_brief` 只读生成当天 morning/evening 简报（到期、待拍板、待回执、今天完成/未收尾），`shui_chase_list` 只读查看待回执（对方是否已回复、已等多久、催办文案）。
- 全自主：`assistant/settings.json` 的 `fullAuto=true`（桌面设置「全自主」开关或 `ton assistant settings set fullAuto=true`）开启后，工作 Agent 直接按完全自主权限执行（Claude Code `--permission-mode bypassPermissions`、Codex `danger-full-access`，委托/自动任务 prompt 不再要求 `waiting_user --approval`）；Shui 主对话的工具 gate 也不再生成普通审批问题。**极危险命令例外**：`rm -rf`、磁盘格式化/擦除、直接写设备、关机/重启、fork bomb、批量杀进程、递归修改根权限、`git push --force`、`DROP DATABASE`/`TRUNCATE TABLE`、根目录 `find -delete` 等仍会保持审批；Shui 委托任务文本命中时由主对话 gate 发起审批，工作 Agent shell guard 在全自主下也硬拦截这些命令（仅用户审批过的具体委托任务可放行），要求代理原样报告而不要绕过。默认关闭；关闭时 Claude 使用 `--permission-mode auto`、Codex 使用 `workspace-write`，工作 Agent 按自身权限策略处理。
- 审批恢复：被拦截的工具调用会把精确参数存进 `ToolApprovalRecord.toolInput`；确认问题会展示命令、写入路径与内容预览或编辑前后文本；用户同意后直接按原工具、原参数执行一次，再把执行结果交给 Agent 判断是否继续低风险后续并汇报；如果模型没有产出有效文字或只回复“好了”，会自动用确定性执行结果兜底；重复调用同一操作会被拦截，另一个高风险操作会再次发起确认。拒绝时写入拒绝记录并结束。旧记录没有 `toolInput` 时回退到原来的提示词续跑。
- Prompt 分稳定前缀与动态后缀：稳定部分包含规则、起点设定、身份、self、画像、工作区和工具；动态部分（当前时间、此刻状态、近期 agent 活动、按当前用户消息检索的长期记忆/lessons/experience、待确认操作）追加在末尾，便于命中模型 prompt cache。长期记忆/用户叮嘱/experience 先用本地 bge embedding（默认复用 `kb/config.json` 的 embedding，也可在 `assistant/semantic.json` 覆写）和可选本地 bge-reranker `/rerank` 做语义召回，再与关键词/近期条目合并；embedding/rerank 请求有超时与失败熔断，失败时自动回退纯关键词，向量写入 `assistant/semantic-cache.json`（查询向量只在内存缓存）。
- 对话发送期间写 `assistant/chat-progress.json`（思考/工具活动/流式正文/自动重试/上下文压缩，15 秒心跳避免长思考被判定过期），桌面每 700ms 调 `ton assistant chat progress --json`，手机端轮询 `/api/progress`，在输入区上方显示「正在查 ton 知识库…」或流式回复文本；请求结束即隐藏。运行中可点「停止」：桌面调用 `ton assistant chat cancel --json`（跨进程写 `chat-cancel.json` 由发送进程轮询中止），手机调用 `POST /api/cancel`（进程内直接 abort），已中止回合记录为用户消息 +「已停止。」。
- 长期记忆存 `assistant/shui-memory.json`（最多 80 条，按正文去重，每条带稳定 `id`；手写/旧条目缺 id 时按内容派生）；每天 preflight 做一次记忆整理（合并同义项、清理一次性内容、整理经验规则并压缩 `lessons.md`，改前快照）。Prompt 注入时先保留 `preference` / `followup` / `fact` 等长期条目，再用最近条目补足，避免被每日自查的 `summary` 挤出上下文。`ton assistant self memory [--json]` 查看、`self remember --text <text> [--kind <kind>]` 手工添加、`self forget --id <id>` 删除；桌面概况「长期记忆」列出条目并可逐条删除。
- 知识库工具（只读）：`shui_knowledge_search`（可按 `source` 限定 all/knowledge/wechat/mail/memory，结果单条截断）、`shui_knowledge_read`（单次最多 8KB）和 `shui_resolve_colleague`（按本地别名表解析同事称呼）；问人物、项目、公司、历史决定时先查再答。Prompt 同时注入用户画像摘要、人物与关系、工作与项目、沟通偏好、长期记忆、`lessons.md` 用户叮嘱和 experience，避免只靠 1.4KB 摘要截断人物信息。
- 未确认的操作 30 分钟后失效；`chat clear` 会同时清除主会话、同步游标与待确认记录，但保留 `self.json`、长期记忆、维护会话和历史的 Support 留痕。

### 后台维护（同一 Shui Agent 引擎）

- 心情更新、每日自查、此刻自述与留言回复、自动换形象方向都运行在同一 pi `AgentSession` 引擎和同一套人设/状态上下文上（`shui-agent-session.ts`、`shui-prompt.ts`、`shui-maintenance.ts`），不再各自直接调用一次性文本模型；对外 Support MCP 的请求统一走事项 + 自动处理链路。
- 后台维护按任务拆分独立会话 `assistant/shui-maintenance-<task>.jsonl`（权限 `600`、超过 64 KB 自动归档到 `sessions-archive/` 后重建、自动压缩、命名锁单飞，默认最多等待 60 秒；交互式 `shui_look` 触发的自述等待 120 秒），不阻塞也不污染主聊天会话或彼此；维护回合的状态、近期事件和历史都在 prompt 里，64 KB 预算只保留最近几轮，避免会话越滚越大（曾出现 mood 单次输入 263k tokens、45s/90s 超时）。维护提示使用紧凑上下文（起点设定/身份/self + 精简画像 + 按任务相关检索的记忆/lessons/experience + 最近 6 条对话截图），避免每次心情检查都带完整 16KB 画像；通用只读 `shui_read_state` 与知识库搜索/读取对每个维护任务可用。
- 任务工具为 `shui_update_mood`、`shui_update_self`（自评/微复盘可同时 `shui_remember`/`shui_record_lesson`）、`shui_save_moment`、`shui_skip_moment`（没有新感受/事件时跳过本次自述，不必为了发而发）、`shui_reply_moment`、`shui_portrait_direction`。每日 self-review 会读取最近两天 Claude Code / Codex / OpenCode 的会话摘要（`kb/agents/recent-*.json`，只读线索）并可写入 `lessons.md`，把其它 Agent 的排查与处理方式沉淀成自己的经验；主对话提示也要求报跨端/主机现状前先查 `archive-agents` 或对应 Agent 会话归档，不拿旧采样当现状。所有状态写入仍由代码校验、加锁并落盘；图片生成仍由图片模型完成。用户明确纠正/追问（如「啥好了」「别老找我确认」「?」）会异步触发一次 `feedback-review` 微复盘，立即沉淀经验、记忆或自我调整；自我/identity 每次变更写入 `self-iteration/snapshots/` 历史快照。
- 用户纠正/追问会进入 `assistant/feedback-queue.json`，由命名锁单飞的 worker 按 15 秒静默窗口合并去重后再跑一次 `feedback-review`（避免连续纠正触发多次模型调用；运行期间新到的纠正下一轮再合并处理）。不同维护任务使用独立模型 profile 和预算：`self-review` / `mood` / `moment` / `feedback` / `memory`，未设置的字段继承 `maintenance` profile。
- 自进化快照覆盖 `self`、`identity`、`memory`、`experience`、`lessons`、`goals`、`notes` 与 `episodes`（`GOALS.md` 每日 preflight 及手动快照），保留每类最近 40 个且内容相同时不重复；`ton assistant self evolution [--json]` 展示周摘要/目标/反思/快照/自述自然度，`self snapshots [category]` 列表、`self snapshot [category]` 手动快照、`self restore <category> [name|latest]` 回滚（回滚前先给当前文件留 pre-restore 快照）。桌面概况新增折叠的「进化」区展示周摘要、长期目标、最近反思和快照计数。
- 更接近人的自我演化补充：`shui-notes.ts` 提供私人笔记抽屉（`shui_write_note` / `shui_read_notes`，存 `shui-notes.json`）；`episodes.ts` 提供关系/共同经历记忆（`shui_record_episode`，存 `episodes.json`，按语义检索注入对话和维护上下文，有意义的对话结束会进入 `conversation-review` 轻量复盘队列）；`shui-events.ts` 从最近聊天、事项结果和私人笔记汇总真实事件流，注入此刻自述、mood 检查和每日复盘；此刻自述支持 `photo=false` 的纯文字念头（不要求 scene、不生成图片），也保留带图形象日记；自我模型新增 `current_focus`、`open_questions`、`tensions` 与 `goal_history`（增删目标可带 `goal_reason`）；每 3 天 preflight 安排一次低风险内部自处探索（读知识库/旧笔记、可写私人笔记，不做外部动作）；`naturalness.ts` 统计最近自述的重复度、开头多样性、篇幅波动、真实事件回应和留言点赞，并注入每日复盘与 `self evolution`。
- 同事邮件称呼：`people-aliases.yaml` 的 `preferred` 会注入自动任务、委托工作 Agent 与 Shui 对话上下文作为「同事称呼参考」；邮件 prompt 明确要求使用 preferred 尊称、不确定时「姓+老师」、严禁直呼全名；`sendAssistantMail` 还会在落库/发送前确定性把裸姓名 + 你好这类称呼改写为 preferred + 您好（未知中文姓名回退为「姓+老师」），防重复和审计使用改写后的正文。
- 自动处理事项结束时确定性写回：用户回答写入 `preference` 记忆、完成结果写入 `fact` 记忆、等待用户/阻塞项写入 `followup` 记忆（与 agent 自己调用 `shui_remember` 互补且按正文去重）；失败与终态仍追加到 `lessons.md`。
- 每次维护回合（成功或失败、调用工具、耗时、回复摘要）追加到 `assistant/shui-maintenance-log.jsonl`；`ton assistant self log [--limit <n>] [--json]` 和桌面概况页「最近维护」查看最近记录。
- 所有 AgentSession 调用（chat/maintenance/task）另写统一 `assistant/agent-calls.jsonl`：任务、类型、耗时、模型、token/cost（含 `cacheRead`/`cacheWrite`）、工具列表、prompt/回复长度、错误；日志超过 2 MB 轮转（维护日志超过 4 MB 轮转，`daemon.log` 超过 2 MB 轮转）；`ton assistant self calls [--limit <n>] [--json]` 查看。
- 对外 Support MCP 的旧 `shui_ask` 已合并进统一的 `shui_request`：同事提问与任务不再分两个工具，也不为每次提问单独起一次性会话，而是都作为 `shui-support` 事项走自动处理链路并把回答/结果写入请求状态；`route=answer` 的同事问答（support-qa.ts）同样运行 Shui 的 pi AgentSession，并接入与主对话相同的只读 MCP（codemode）和共享 skills，可自行查知识库/产品版本/Jenkins/禅道等只读信息；查不到或需要写操作/运行代码/登录服务器时调用 `shui_support_escalate` 回退到任务流程（全自主 下由工作 Agent 自动处理，不需主人审批；隐私/高风险仍按判官规则审批）；QA 的 `read` 仅限技能说明文件，MCP 写工具被 guard 拦截并提示转交工作 Agent。历史 ask 会话文件与 `assistant/channels/<同事ID>/chat.json` 留痕继续可读。
- triage、草稿起草、用户画像抽取也改为通过一次性（内存会话）pi `AgentSession` 与结构化提交工具（`shui_triage_submit` / `shui_draft_submit` / `shui_profile_submit`）运行（`shui-task-agent.ts`），不再直调一次性文本模型。它们保留各自的专用系统提示（triage 判官、用户口吻草稿、画像分析器），与 Shui 自身对话/维护人设区分。

### 身份与用户画像

- `self.json` 的 `intro` 是对话侧栏/手机介绍页显示的自我介绍，随每日 self-review（超 7 天未更新会在 prompt 中明确要求重写）、反馈微复盘和主对话 `shui_update_self` 更新，`intro_updated_at` 记录最近一次改写时间；`narrative` 是长期自我叙述，`moment` 是独立的此刻形象日记。
- `identity.md` 是可演化的背景与身份设定；`core.md` 保存固定身份事实（姓名/性别/出生年 2008/年龄按出生年计算/人类身份/起点（见 core.md）/岗位特助/起点特质/基础面容），只注入 prompt、不在界面展示，自评不可改写；性格、说话方式、爱好、审美、价值观和长期目标 goals 由可演化的 `self.json` 承载，每日 self-review、反馈微复盘和主对话 `shui_update_self` 可更新，`reflections` 会注入当前自我上下文。
- `profile.json` 是自动生成的用户画像（关于用户，不是 Shui）：分节事实、置信度、证据、pinned。`profile.md` 是只读渲染，`history/` 保留快照可回滚。
- 每日触发：tick 在角色门与采集同步之后检查 `profile_due`（enabled、dailyHour、今天未成功、无退避、无锁），只写 request 并 detached spawn `ton assistant profile analyze --auto`；子进程做模型调用，不占 tick 的 120s 预算。
- 增量只读水位后的微信/KB/记忆/行为证据；全量按会话批次继续，`baseline_cursor` 记录进度，受 `maxCallsPerRun` 限制。
- triage 用身份卡 + 画像的提醒策略；auto/禅道注入身份卡与画像摘要；草稿只注入沟通/偏好/人物，保持用户本人的口吻。
- 旧 `prefs.md` 只用于首次迁移（pinned）与无画像时的回退；有画像后不再读取。

### tick 输出（schema v1）

```json
{
  "schema": 1,
  "run_id": 42,
  "started_at": "2026-11-13T09:30:00+08:00",
  "finished_at": "2026-11-13T09:30:04+08:00",
  "trigger": "timer",
  "probes": {
    "spc-knowledge": { "ok": true, "candidates": 3, "ms": 820 },
    "zentao": { "ok": true, "candidates": 2, "ms": 310 },
    "ton-kb": { "ok": false, "error": "知识索引读取失败", "ms": 12 }
  },
  "model_calls": 1,
  "decision": "report",
  "reason": "2 条需要今天处理",
  "batch": {
    "id": "b_01J...",
    "items": [
      {
        "id": "itm_01J...",
        "server": "spc-knowledge",
        "stream": "wechat",
        "urgency": "P1",
        "title": "王老师问周五家长会能不能到",
        "why": "3 小时前发的，明天上午截止，你还没回",
        "context": "私聊 · 王老师",
        "suggested": "draft_reply",
        "actions": ["now", "later", "mute", "more"],
        "anchor_label": "打开会话"
      }
    ]
  },
  "degraded": ["ton-kb"],
  "exit_code": 2,
  "pending": 4
}
```

`decision=silent` 时 `batch` 为 `null`。`pending` 是本轮结束时真正需要处理的 `reported + working` 条数，供托盘角标使用；`counts.open` 才是待办页的全部条目（含 `later`/`muted`）。`probes` 以 server 名为键；失败项只有 `{ok:false,error,ms}`；因没有 root 等原因跳过的数据源带 `skipped:true`。

`--mock <file>` 用 fixture 替代所有数据源与 triage，条目仍走真实的 store 与策略；桌面端在没有核心实现时用它开发。mock 词表与示例在 `packages/coding-agent/test/fixtures/assistant/batch.json`，格式以 `src/extensions/assistant/mock.ts` 头注释为准。

### inbox 输出

```json
{ "schema": 1, "items": [ ... ], "counts": { "open": 6, "pending": 3, "later": 1, "muted": 2 } }
```

### activity 输出（schema v1）

自动处理与回写的工作动态，桌面「动态」页的数据源：

```json
{
  "schema": 1,
  "now": "2026-11-19T15:00:00+08:00",
  "settings": { "enabled": true, "auto_handle": true,
                "coding_agent": "claude", "agent_timeout_hours": 2,
                "tick_minutes": 15, "paused_until": null },
  "last_run": { "id": 142, "started_at": "...", "decision": "report", "reason": "...", "...": "runView 原样" },
  "filters": { "kind": "agent", "trigger": "auto", "hours": 24 },
  "summary_24h": {
    "agent": { "total": 2, "ok": 1, "failed": 1, "attempts": 3 },
    "draft": { "total": 1, "ok": 1, "failed": 0, "skipped": 8, "attempts": 9 }
  },
  "entries": [
    {
      "event_id": 201, "ts": "...", "run_id": 142,
      "trigger": "auto", "kind": "agent", "ok": true, "result": "launched",
      "status": "running",
      "message": "已在 xfce4-terminal 打开 Claude Code",
      "text": null, "skip_reason": null, "failure_kind": null,
      "verification": { "verdict": "done", "reason": "测试通过", "ts": "..." },
      "can_retry": false,
      "item": "ItemView 原样；事项已被清理时为 null",
      "notes": [ { "id": 203, "ts": "...", "status": "done", "message": "已修复并提交 abc123",
                   "evidence": "npm test; abc1234", "wrapper": false, "verified": true, "queued": false } ]
    }
  ]
}
```

- 过滤参数：`--kind agent|draft`、`--trigger auto|manual`、`--hours <n>`（如 24）；`filters` 原样回显。`entries` 来自 `auto_handle`，外加手动启动编码代理的 `act_open_zentao`（`trigger: "manual"`）；按事件 id 倒序，`--limit` 默认 30、上限 100。`--before <event_id>` 是分页游标。
- `kind`：`agent` 或 `draft`。`result` 取值 `draft|launched|created|manual|failed|skipped`。
- `summary_24h` 按**事项去重**：重试只增加 `attempts`，不增加 `total`；取每个事项最新的可见自动锚点判定成功/失败。`draft.skipped`（上下文不足、未调用模型）单独计数，既不算 `total` 也不算 `failed`。
- 旧版本把「没有可起草的会话或邮件」记为失败；读取时按 `skipped` 重新归类，避免历史 24 小时数字继续污染。
- `status`：编码代理条目的跟踪状态，draft 为 `null`。有回写时取最新 note 状态；无回写且事项已关闭为 `closed`；心跳超时为 `timeout`；15 分钟内有心跳为 `running`；否则 `launched`；启动失败为 `failed`。
- `verification`：该轮最近一条 `agent_verified` 的结论（`done|blocked|needs_user`），没有则为 `null`。
- `can_rerun`：编码代理事项且不在运行中（`running/launched/progress/verifying`）时为 true。`ton assistant retry <id>` 对通用任务重新拉起 detached auto runner，对禅道重新打开终端；运行中会拒绝。
- `notes` 只挂在同一事项的一轮动作内，避免旧草稿/旧派发误挂后来的回写。

### trace 输出（schema v1）

`ton assistant trace <item> [--tail <n>]` 返回 `{schema, item, server, stream, item_key, payload, events, work, runs}`。`work` 是给面板「查看过程」用的归一化结构：

```jsonc
{ "work": {
  "kind": "agent", "trigger": "auto", "status": "done",
  "attempts": [{ "event_id": 201, "ts": "...", "run_id": 142, "result": "launched",
                 "status": "done", "message": "...", "notes": [], "answers": [],
                 "beats": { "count": 6, "last_ts": "..." },
                 "verification": { "verdict": "done", "reason": "...", "ts": "..." },
                 "text": null, "skip_reason": null, "failure_kind": null }],
  "logs": { "auto": { "path": "...", "exists": true, "bytes": 51234, "lines": 120,
                      "truncated": false, "text": "..." },
            "verify": { "path": "...", "exists": false, "bytes": 0, "lines": 0,
                        "truncated": false, "text": "" } }
} }
```

- 每次启动（`auto_handle` / `act_open_zentao`）是一个 attempt；两次启动之间的 `agent_note`、`answer`、`agent_beat`、`agent_verified` 归属前一次。
- `--tail` 默认 0，表示不读日志；最多 500 行 / 64 KiB，只读文件尾部，缺失文件返回 `exists:false`，不抛错。
- 原始 `events` / `payload` 仍然返回，供「原始事件」折叠查看。

### 通知消息

`ton assistant flow <item> --limit <n> --json` 返回同一 `ref` 的最近通知历史（`entries[]`：id/title/body/kind/ts）、固定 `flow_title` 以及当前任务的 `needs_approval/needs_answer`。气泡在流程卡首次出现和重新打开时拉取这份历史，关闭只 ack 当前通知，历史仍能从命令取回。

`ton assistant notify` 的 payload 带 `ref`（关联任务）和 `kind`（progress / approval / question / done）。气泡端按 `ref` 合并为一张流程卡，时间线追加消息；审批/回复按钮直接作用于 `ref` 指向的任务，而不是通知本身。带 `ref` 的流程更新不是独立待办行：不计入待办数/未读，不再进入气泡冷却队列，也不参与每日复查（只随所属任务卡展示）。

### 同事助理 MCP

`ton assistant support-mcp` 管理同事 token（`~/.ton/agent/assistant/support-mcp.json`，只存 SHA-256 哈希；明文只显示一次）和独立的 HTTP MCP 服务（`/mcp` 需要 Bearer token，`/health` 返回 `{ok,name:"shui-support"}`）。同事通过统一的 `shui_request` 提问或提交需要执行的操作、`shui_wait`/`shui_check` 查询进度（`shui_ask` 已合并，旧名仅保留隐藏兼容别名，不再出现在 tools/list）。默认每个请求生成一条 `ton/notify`（`source=shui-support`）审批事项，发到主人对话并立刻弹一次气泡，同时写 `notified_at` 与 `notified` 事件，所以下一轮 tick 不会重复弹；卡片来源显示「同事请求」。开启 `settings.fullAuto` 时，先由 `support-policy.ts` 做确定性规则快速判定（命中直接审批），未命中的再交给判官模型 `support-judge.ts`（复用 `models.judge` / `kb/judge.json`，与微信判官同一个判官模型）做语义判断，同时区分 `route=answer|task`：只有不含主人隐私、可由 Shui 只读 MCP/skills/公开资料回答的问题（自我介绍、公开资料问答、通用常识、产品版本/发布记录、Jenkins 构建状态、禅道查询等只读查询）由 `support-qa.ts` 走 Shui 自己的轻量 AgentSession（接入只读 MCP 与共享 skills）直接回答并返回 `status=done`，不建事项也不启动工作 Agent；查不到或需要写操作/运行代码/登录服务器时 `shui_support_escalate` 回退任务流程（全自主 下直接交工作 Agent，不额外加审批）；询问「今天有什么事儿 / 有哪些待办 / 工作清单 / 日程」等主人私人安排一律算隐私需主人审批，QA 工具也不提供收件盒/任务状态，绝不向同事直接暴露工作清单；需要操作或外部查询的才进入任务流程：普通请求直接置为 `auto_kind=agent` 并交给自动处理代理后台执行（不建审批、不弹审批卡，同事直接 `shui_wait` 等结果）；规则保持克制，普通内部邮件、测试环境改配置/重启/部署、清理临时文件、查部署文档、在业务用户库按手机号/用户 ID 查绑定产品与用户详情等正常研发/运营查询不拦；只有疑似涉及主人隐私/敏感数据（聊天记录/邮件内容/密码凭证/家庭与子女信息如放学/学校/班级/成绩、个人信息、主人私人资料、以及私有 `assistant/privacy-terms.txt` 中逐行列出的敏感词如家庭成员姓名/学校等）或疑似高风险操作（删除清空/关机/生产环境发布部署重启/对外发客户消息/支付合同/权限凭证/数据库写入/绕过规则等）才走审批；判官模型进一步识别改写/隐晦问法，判官不可用或无法解析结果时保守转审批；自动处理代理的提示词也会在此类同事请求中要求遇到隐私或高风险时停下请求审批，且不预加载主人画像、长期记忆、私人经验或内部 lessons。未开启 全自主 时全部请求都走审批。审批卡片（气泡/收件箱/对话快捷按钮）支持「以后这类直接放行」（`approve <id> --always`）：当前请求照常执行并保存为 `assistant/approval-rules.json` 中的规则；后续同事请求先做精确匹配，再由判官按规则语义判断是否属于同一类需求（要求对象/范围/风险不更高），命中则直接自动执行，不再弹审批；后台自动任务提示也会带上长期放行规则，让工作 Agent 可跳过同类审批。可用 `ton assistant approval-rules list | remove <id>` 查看或删除规则。助理上班开关关闭或 `support-mcp.json` 的 `enabled=false` 时 token 一律拒绝（503）。守护进程启动时和每轮 tick 后都会对账：配置要求启用且助理在岗时，若 `/health` 不回答就重启 detached 服务（pid 文件可能被重启后的其他进程复用，不单独采信）；配置关闭或助理不在岗时停掉仍在运行的本机服务。设置页的 MCP 管理窗在已启用但未运行时提供启动按钮，工具栏的「留痕」按钮（`ton assistant support-mcp traces [--id <同事>] [--limit <n>] [--json]`）按同事汇总 `shui_request` 请求（含审批与执行结果，来源于 `support-mcp-requests.json` 与 state.db）及历史 ask 留痕（`assistant/channels/<同事ID>/chat.json`；已删除 token 的留痕不在界面显示，磁盘文件保留）；同一同事 30 分钟内提交相同/高相似（标题、字面 bigram 相似度）的活跃请求会复用已有 `request_id`，其余有活跃请求时再交判官做语义去重（换措辞重试、超时后追问同一任务等也识别），不重复建事项或弹审批卡片；同事请求完成后也不再通过自动任务的完成/失败气泡向主人重复弹同名通知（结果仍只回给同事的 `shui_check`/`shui_wait`）；MCP 工具描述、initialize instructions 以及 pending 响应的 `next_action` 都会明确要求返回非终态或 `timed_out` 后继续用 `shui_wait` 轮询，不能因一次等待到期就结束本轮。

### 自动处理边界与高风险审批

- 只读动作（知识库/禅道/Jenkins/CI 查询、git log/status、只读 SQL、SSH 只读排查、curl GET）和可回滚的对外动作直接执行。
- 助理可自主决定发邮件：当它发现一件事最好由自己提醒/同步给相关人（不限于任务卡点、资源告警、部署影响等），并自行评估低风险（明确的内部同事、只写已核实事实、不给处理建议、称呼友好（不确定名字时用「同事，您好」或「老师，您好」）、语气客气、提醒而非催促、不涉及敏感信息或承诺）时，可直接用 `ton assistant mail send` 发送，无需用户确认；工具按事项/收件人/相似主题和稳定 `dedupe-key` 强制防重复并写入 `outbound_mail` 审计表。收到 duplicate 不得换说法重发。
  每封助理邮件自动抄送发件账号本人（即用户邮箱）；发件显示名优先账号 `fromName`，否则使用当前助理名（`settings.assistantName`），不写死固定落款；如果用户已在 To/Cc/Bcc 中则不重复添加。发信账号复用 `collectors.json` 的邮箱账号（可选 `smtpHost`/`smtpPort`/`smtpSecure`/`fromName`/`defaultSend`；未配 `smtpHost` 时由 `imap.*` 推导为 `smtp.*`，默认 465 SSL），密码沿用 `collector-secrets.json` / `passwordEnv`。同一收件人 + 相同事项/相同 `dedupe-key`/相似主题或共同标识（IP、单号等）在 `TON_MAIL_DEDUPE_HOURS`（默认 24 小时）内会被工具拒绝并返回已有发送记录。正常邮件回复用 `--reply`（或主题 `Re:` / `回复:`，有原邮件 Message-ID 时加 `--in-reply-to`）标记：会跳过相似主题/同收件人启发式拦截，并写入 `In-Reply-To` / `References` 邮件头；显式相同 `dedupe-key` 仍会拦截。`assistant mail accounts|verify|sent` 用于查看账号、连接自检和审计。
- 高风险邮件/消息（外部或未知收件人、敏感/保密信息、价格/合同/法律/人事/财务、需要承诺或催促施压、群发等）、删除远端数据、force push、支付、生产库写入/迁移、权限/凭证变更属于高风险：代理必须先停下，写 `agent_note`，带 `status=waiting_user`、`approval=true`、具体命令/目标/影响/回滚方式。
- 事项进入 `needs_approval=1`，面板和气泡卡片显示「需确认」，提供「确认执行」（两段确认）和「拒绝」。
- 普通 `waiting_user`（不是高风险审批）进入 `needs_answer=1`，面板和气泡卡片显示「回复」输入框；提交后调用 `answer` 继续处理。
- `approve` 写一次性 `approval` 事件并重新派发；下一次运行时提示词会带上「用户已确认本次高风险动作」，只对这一次有效。`reject` 写 `approval_rejected` 并回写 blocked，不再派发。
- 任务授权标签统一为 `auto-approved`（memory 源映射为 `allow_publish=true`）；不再识别 `auto-publish`。

### runs 输出（schema v1）

桌面「日志」页的数据源：`{ schema: 1, runs: [runView + events], empty: { total, last_at } }`。`--limit` 默认 20、上限 100；`--offset` 对过滤后的结果分页。

- 空探测：`decision='silent'`、`error IS NULL`、且没有任何 `events.run_id` 指向它。定时器空转一次只留这一行，默认不返回；`--all` 才返回。`empty.total` / `empty.last_at` 是不受分页影响的全量计数与最近时间，面板用它渲染底部「另有 N 次空探测」汇总行。
- 非 `silent`、带 `error`、以及尚未完成（`decision` 为 NULL）的行始终返回。SQL 里要写成正向「保留」条件而不是 `decision <> 'silent'`：`COALESCE(decision,'') <> 'silent' OR error IS NOT NULL OR EXISTS (SELECT 1 FROM events WHERE run_id = runs.id)`，否则三值逻辑会把未完成行一起滤掉。
- 空探测照常落库：`runs` 行是 `events.run_id`、轨迹、`status.last_run`/`last_probes`、autoHandle 归属的锚点，只在列表层隐藏。

### note

`ton assistant notify --title <text> --body <text> [--key <id>] [--source <text>] [--ref <text>] [--untrusted] [--bubble]`：往待办插入一条 `ton/notify` 系统条目，属于一次性通知，最多送达一次：`--bubble` 在助理上班时向 `assistant/bubbles/` 投一个 JSON 文件（桌面轮询后立刻用同一个气泡卡片展示，不等下一轮 tick），并立即写 `notified_at` 与 `notified` 事件；未用 `--bubble`（或上班关闭时创建）的条目由下一轮 `tick` 气泡一次并写 `notified_at`。已送达过的通知留在收件箱直到用户处理，但不会在 `cooldownHours` 或 `--force` 时再次气泡；`--key` 幂等，`--untrusted` 会把 P0/P1 降为 P2；卡片按钮仍对该真实条目生效。供定时 prompt、脚本或其他本地流程使用；内容由调用方决定，ton 不写死通知文案。

`ton assistant note <id> --status progress|done|blocked|failed|verifying|waiting_user --message <text> [--evidence <text>]`：编码代理结束工作时回写一条结果，写 `agent_note` 事件（`actor: "agent"`），复制该事项最新 `auto_handle` 的 `run_id`。

`note` 记录并展示；状态同时改变事项状态：`done` 关为 `done`（close_reason `agent_done`），`progress` 保持/置为 `working`，`blocked`/`failed`/`verifying`/`waiting_user` 从 `working` 放回 `reported`，让它在收件箱里可见并交给下一轮策略（`verifying` 等 CI，`waiting_user` 等用户回答，`failed` 可重试，`blocked` 等外部条件）。`--evidence` 写进 event detail；自动任务（环境变量 `TON_AUTO_ITEM` 指向该事项）报 `done` 但没带 evidence 会被拒绝，避免「说完成了但没有证据」。终端包装脚本的 exit-code 回写带 `--wrapper`，只补空缺、不自动关单，也不会覆盖已有终态。禅道状态仍由编码代理用 zentao MCP 回写。`message`/`evidence` 截断到 2000 字，事项不存在时退出码 1。

`ton assistant answer <id> --text <回答>`：记录用户对 `waiting_user` 问题的回答，把事项放回 `reported` 并立即重新派发一次；`autoTaskPrompt` 会把最近三条回答带进新 prompt，代理继续同一事项而不是重开。

`ton assistant dismiss <id>`（等价 `ack --reason not_mine`）：除关闭条目外，按 payload 里稳定的键写一条抑制规则（GitHub Actions → 整个 repo；微信 → peer；邮件无稳定键时用标题关键词），存放在 `assistant/suppressions.json`。数据源在 triage 前过滤命中规则的候选；`ton assistant suppress list|rm <id>` 查看和删除。

包装脚本用隐藏的 `--wrapper` 调用：同一轮启动如果已经有终态回写（`done`/`failed`/`blocked`），这次回写直接忽略。代理已经回报完成后，用户关终端产生的 exit 129 不该把成功的任务改成「失败」。

### beat

`ton assistant beat <id>`：终端包装脚本在代理存活期间每 5 分钟调一次，写 `agent_beat` 事件（`actor: "agent"`，无 detail）。它只表示「进程还活着」，不展示为 note，动态页用它把「已启动」升级为「运行中」。

### 启动后的跟踪

`open_zentao` 的命令包了一层 shell：

- shell 忽略 `HUP/INT/TERM`，所以关终端窗口、Ctrl-C、`kill` 都不会在回写前杀掉包装脚本；子进程（编码代理）照常收到信号退出，脚本按 `$?` 回写 `done`（exit 0）或 `failed`（exit ≥128 注明 129=终端关闭、130=Ctrl-C）。包装脚本的回写带 `--wrapper`，代理已经报过终态时不会覆盖（见 §8 `note`）。
- 代理存活期间后台每 5 分钟 `beat` 一次（心跳在终端关闭后仍继续，直到包装脚本退出）。
- 代理没回写、心跳也停了（`kill -9`、重启、卡死）时，`tick` 的 `reconcileLaunches` 在最后一次心跳/启动/回写之后超过 `agentBeatTimeoutMinutes`（默认 15，0 回退到 `agentTimeoutHours`）时，自己写一条 `blocked` + `timeout: true` 的 `agent_note` 并把事项放回 `reported`；之后按重试上限决定是否重新派发。通用自动执行器（`ton assistant auto`）自己每分钟写一次 `agent_beat`，所以这个判断不依赖终端包装脚本。
- 同一工作区同时只跑一个自动代理：`tick` 派发前和包装器启动时都会检查 `assistant/locks/<hash>.json`（内容含 pid）。锁被占用时事项不消耗重试次数，保持 `reported` 等下一轮；占用者崩溃后 pid 不存活或锁超过 45 分钟会被清掉。`autoPush` 为 `ci` 时只有 GitHub Actions 修复可以 commit/push，`all` 放开给所有自动任务，`off` 只做本地修改。CI 修复推送后，`tick` 的 `verifyPending` 会继续查该 workflow/branch 的最新运行：成功关单，失败放回重试，仍在跑就等；被更新提交取消的运行不算失败。派发前还会先查失败之后是否已有成功运行，已恢复的直接关单，不重复修。
- 手动「马上做」仍保留原来的防重复规则：`open_zentao` 启动前先看最新一次 `launched` 事件的后续 —— 有 15 分钟内的 `agent_beat`（或启动不足 2 分钟、首个心跳还没落地）且最新 note 不是终态时，说明代理还活着，直接返回「已在运行，没有重复派发」，不打开第二个终端；这次点击只写一条 `act_refused` 事件留痕，不进动态页。心跳过期、已有终态 note 或旧版启动（无心跳且超过 2 分钟）时允许重新派发。

### ack

`ton assistant ack <id...>`：批量批复，一次最多 200 个 id，重复 id 自动去重。输出 `{schema:1, ok:true, acked:[ItemView...], skipped:[{id, reason}]}`；未知、已删除、重复、已处于目标状态（`unchanged`）的 id 进 `skipped`，不中断整批，部分跳过仍退出 0。`--state done` 时整批只扫描一次数据源再逐条回写（契约 §14），回写说明汇总在 `notes`。人类模式单条显示「已完成：标题」，多条一行汇总。

### dismiss

`ton assistant dismiss <id>` 等价于 `ack <id> --state done --reason not_mine`：本地标为已处理并关闭（`state=done`, `close_reason=not_mine`）。若该条目的服务器实现了 `ton_assistant_resolve`，同时回写 `cancel`（契约 §14），由数据源决定落地方式（例如 spc 取消记忆）；没有写回工具的来源只关 ton 自己的卡片。写回失败、超时或 `ok=false` 只记 `resolve_failed` 警告，不回滚本地关闭。

### delete

`ton assistant delete <item|activity|run> <id...>`：批量删除，一次最多 200 个 id，超过报错；重复 id 自动去重。输出 `{schema:1, ok:true, deleted:[...], skipped:[{id, reason}]}`，人类模式一行汇总；部分跳过仍退出 0（否则面板整批失败），用法错误或未知 kind 退出 1。

- `item`（待处理/静默/历史）：置 `state='deleted'` 墓碑，清空 `snooze_until`/`muted_until`，写 `delete` 事件（detail 带原状态）。之后所有列表、计数、tick 自动处理都看不到它，`(server, stream, item_key)` 命中墓碑后也不会重建。已删除的 id 再删返回 `deleted`；`ack`/`note`/`beat`/`act` 对墓碑报 `item "..." was deleted`。
- `activity`：只接受动态页会显示的条目（`auto_handle`，或没有同 ts 自动行的 `act_open_zentao`），置 `events.hidden=1` 并写 `activity_hide` 审计事件（不进动态流）。事件本身保留：回写归属、`reconcileLaunches`、包装脚本抑制、autoHandle 去重仍读它，所以隐藏一条启动不会引起二次派发。`trace` 仍能看到原始事件。
- `run`（日志）：硬删 `runs` 行；事件不动（与 30 天 retention 一致）。未完成且启动不到 10 分钟的 run 是正在写的那轮，跳过。

存活守卫：事项或动态条目的最新启动仍有存活代理（15 分钟内心跳，或启动不足 2 分钟且无终态 note）时跳过，reason=`agent_running`；run 未完成且年轻则 reason=`running`。其余跳过原因：`unknown`、`deleted`、`not_entry`。

### settings

`ton assistant settings` 打印解析后的生效设置、路径与 `errors`；`settings set key=value ...` 深合并写回 `settings.json`（保留用户手写的未知键）。键必须是默认设置里存在的点分路径（如 `zentao.taskDueHours=24`），值按 JSON 解析（`["a","b"]`、`true`、`3`），类型不符报错退出。数据源没有配置键：接哪些服务器只由 `mcp.json` 决定，不存在 `servers` / `probes` 之类字段。桌面「设置」页用它保存离机通知等设置。

### doctor

`ton assistant doctor [--json]`：自检运行环境，不写任何状态。报告字段：

- `schema`/`version`/`commit`/`source`/`binary`：当前二进制来自哪里（源码启动器还是独立二进制）、提交号；
- `path_ton`/`path_ton_matches`：PATH 上的 `ton` 是否与当前运行的是同一份。比对面包含启动器脚本（shebang 指向同一入口也算匹配），避免桌面壳与 CLI 用不同版本互相打架；
- `runtime`：state.db 路径、大小、各状态计数；
- `settings`：`enabled` / `auto_handle` / `tick_minutes` / `coding_agent` / `paused_until`；
- `sources`：并行探测所有数据源（契约、禅道、ton-kb，各受 `maxProbeMs` 约束；桌面给 `doctor` 20s 总预算），外加 `failed` 列出工具列表都读不到的服务器。每项 `{server, kind, ok, skipped, ms, streams, items, warnings, error}`；`skipped` 表示该来源无事可做（如 ton-kb 没有配置 root）。

桌面「概览」页用同一份 JSON 渲染「自检」卡：PATH 不一致时给 `path_ton` 加红点；`skipped` 显示「跳过（未配置）」；失败显示错误摘要。

## 9. 桌面端契约

- 定时器归桌面端。它 spawn：`ton assistant tick --json`，超时 120s。
- 只读 stdout 的 JSON；stderr 只写日志。
- 退出码 `2`：正常展示，但托盘显示黄色状态；`1`/超时：不弹窗，托盘红色，菜单里可见错误摘要。
- 按钮 → 命令映射：

| 按钮 | 命令 | 卡片行为 |
|---|---|---|
| 收到/完成/已处理 | `ton assistant ack <id> --state done` | 收起（通知、任务、邮件等按类型显示不同文案） |
| 马上做 | `ton assistant ack <id> --state working` 然后 `ton assistant act <id>` | 展开结果区；memory 任务在这里交给工作代理执行，不会被当成「打开笔记」 |
| 知道了（2 小时） | `ton assistant ack <id> --state later --for 2h` | 立刻收起该卡 |
| 删除 | `ton assistant delete item <id>` | 收起 |
| ⋯ → 已处理 | `ton assistant ack <id> --state done` | 收起 |
| ⋯ → 推迟今晚/明天 | `ack --state later --for tonight\|tomorrow` | 收起 |
| ⋯ → 不是我的事 | `ton assistant dismiss <id>`（等价 `ack --state done --reason not_mine`，并向支持写回的来源回写 `cancel`）；只在来源支持写回时显示 | 收起 |
| 底部「全部知道了」 | 对 batch 内每条执行 `later --for 2h` | 整窗收起 |

- 桌面端不做本地缓存副本；每次打开面板都重新 `inbox --json`。气泡窗口的数据在创建时注入，操作后不再回读（除结果区）。

「待办 / 历史 / 动态 / 日志」的列表操作：

- 每个列表顶部有工具栏：「选择」进入多选，卡片前出现复选框；「全选已加载」只覆盖当前已加载的卡片，「删除所选 (N)」两段确认——第一次点击变成「确认删除 N 项？」，3 秒内再点才执行，没有模态框；单条删除用卡片上的「删除」，同样两段确认。切换标签或删除后自动退出多选。待办页另有「已处理所选」（`ack --state done`），确认与分块方式相同。
- 删除走 `ton assistant delete ...`（见 §8），超过 200 个 id 按 200 分批；完成后 toast `已删除 N 项`（有跳过时附 `，跳过 M 项`）并整页重载当前标签。批量处理同理，跳过原因见 §8 `ack`。
- 历史与日志每页 50 条，「加载更多」用 `--offset` 追加；动态同样每页 50 条，但用 `--before <最后一条 event_id>` 游标追加——25 秒轮询会在顶部插入新事件，offset 会重复或漏条。
- 日志默认隐藏空探测（见 §8 runs），底部一行「另有 N 次空探测（最近 HH:mm）· 显示」可切到 `--all` 全量；离开标签页即复位为默认过滤。
- 动态页轮询：多选模式或已加载超过一页时，25 秒轮询与 `assistant-state` 只重拉 `activity --limit 1` 并原地替换顶部状态卡，已加载条目与选择状态保持不变；否则整页刷新，新事件照常实时出现。

「动态」标签页：

- 数据来自 `ton assistant activity --json`（见 §8），面板打开期间每 25 秒轮询一次；
- 运行态不进数据库：调度器真正执行 tick 时把 `running/started_at/last_*` 写进 Rust 内存，并通过 Tauri 事件 `assistant-state` 推给前端；面板打开时用 `assistant_state` 命令补一次快照；
- 事件载荷与 `assistant_state` 返回值一致：`{running, started_at_ms, last_finished_at_ms, last_exit_code, last_decision, last_reason, demo}`；
- 编码代理的 `note` / `beat` 回写不经过桌面端（代理和包装脚本在自己的终端里调 CLI），桌面只读 `activity` 展示。徽标用条目的 `status`（已启动/运行中/进行中/已完成/失败/被卡住/已关闭/超时未回报），不再只看启动结果；长时间无回写会由 `tick` 补超时 note（见 §8「启动后的跟踪」）。

## 10. 配置

`~/.ton/agent/assistant/settings.json`（首次 `tick` 自动生成默认值）。完整键、默认值与类型见 [SETTINGS.md](./SETTINGS.md)（由 `defaultSettings()` 生成，`npm run check` 会拦截漂移），这里不再手写副本。

数据源没有配置项：接哪些服务器、读哪些 stream 只由 `mcp.json` 与各服务器暴露的工具决定（见 [PROBES.md](./PROBES.md)），所以这里没有 `probes` / `servers` / `wechat` / `memory`。`zentao` 块只有适配器的两个时间阈值；「打开禅道」链接的 base URL 从检测到的 zentao MCP 端点自动推导（`https://host/mcp` → `https://host`），也不提供配置项。`knowledge.collectorSyncMinutes`（默认 15）控制 tick 前置启动归档采集器的最小间隔。`terminal` 留空时 `act open_zentao` 用系统默认终端。后台自动任务/定时任务调用 Claude Code 时会带 `--strict-mcp-config --mcp-config <assistant/guards/claude-auto-mcp.json>`，只加载 `ton-knowledge` 与 `jenkins` 两个 MCP，避免每次启动加载所有互动会话 MCP；禅道专用派发仍按需加载禅道工具。`codingAgent` 决定禅道事项交给谁处理：`claude`（Claude Code CLI，默认）或 `cursor`（cursor-agent），ton 自己不写代码。`autoHandle`（默认 `true`）打开 tick 内的自动处理。triage 给每条候选一个 `handle`：`agent` 交给通用自动执行器（所有渠道/需求同一流程，先判断是否有把握：能查清、执行、回复的直接做完，必要时内部邮件回复/同步，不确定或高风险才停下问用户）、`draft` 只给必须用户本人回复的事项起草草稿、`none` 只报告；同事/内部请求邮件默认走 `agent`。禅道（含研发需求）仍走专用终端派发：bug 修完标记已解决、不关单；任务/需求由 Claude Code 判断能做就做、只能准备就准备好。契约条目的 `agent` 走 `ton assistant auto <id>`：先查失败是否已恢复，再按 `workspaces`/`repoRoots` 的 remote 精确匹配工作区，拿锁、写心跳、预检索记忆/知识/技能，然后由后台 ton prompt 完成或准备；GitHub Actions 修复在 `autoPush` 允许时 commit/push 并跟踪 CI，其他任务按通用流程完成或准备，低风险内部提醒/回复邮件可自主发送，高风险动作先停下确认，结束用 `note --evidence` 回写；`verifying` 由 tick 继续验证，`waiting_user` 等 `answer`，`failed` 按上限重试。对话里有待办问题时，用户新消息先由判官模型（`pending-reply-judge.ts`，复用 `models.judge`）判断是否真的在回答该问题：寒暄、感谢、表扬、新话题都走正常 Shui 对话，不劫持；只有确实作答（验证码、决定、补充信息等，或用户显式引用/选择该问题）才路由给事项，且不再发「已转给 Agent」文字气泡，只保留「已回复」小标记（`question_ack` 文本为空，旧历史里的模板文字在界面隐藏）；审批问题只有回复「同意/拒绝」才路由，其他话按普通对话处理。在对话里问过且用户已回答（对话或待办均可）或已确认审批的事项，终态回写（`done`/`failed`/`blocked`、CI 验证结果、心跳超时）会同步一条带关联待办的结果消息回对话；非对话渠道的回答也会把问题标为已回复并记录回答（在气泡里回复待办时，同步到对话的用户消息会引用原待办问题并带上 ref_item_id/ref_title，避免助手看不懂上下文）；审批被批准/拒绝、事项被处理/删除或在别处以终态关闭时，未回答的对话提问会同步落定为已批准/已拒绝/已关闭/已删除，不再计入未读或阻塞下一条消息路由（`tick`、`chat history/unread` 和各写操作后都会对账，同一事项重新打开后的旧提问归入上一次发生）。完成后发 P3 通知，失败 P2；`autoBubble`（默认 `true`）让开始/关键节点/结果同时发大气泡。`draft` 预起草只处理带 `reply` 块或非自动通知（`doc.automated=false`）的文档，只起草不发送；每 tick 最多 3 项、总预算约 25 秒，自动条目按 `auto_handle` 的 launched 次数计重试（CI 3 次、通用 2 次、禅道 1 次），草稿按 `observedAt` 版本去重。`agentBeatTimeoutMinutes`（默认 15，0 回退到 `agentTimeoutHours`）是心跳超时：包装器停止心跳且没有终态回写时，`tick` 自己补一条「被卡住」的 note 并放回待办。`identity.ownedRepos` 非空时，只有这些仓库的 CI 失败会进收件箱；`skillRoots` 是自动任务预检索 SKILL.md 的目录。字段类型不符时保留默认值并在 `tick` 的 stderr 报告。

没有「过期记忆自动取消」的配置：时间盒事项由数据源给 `expires_at`，过期后 ton 关闭并回写 `resolve(cancel)`（契约 §14）；数据源自己决定是否随之取消记忆。

提醒规则现在来自用户画像的 `reminders` 节：由每日分析结合 `prefs.md`（首次迁移为 pinned）、静音/删除/降级反馈和抑制规则生成；triage 只读画像，没有画像时才回退旧的 `prefs.md`，长度 2KB。面板不再编辑 `prefs.md`，身份卡 `identity.md` 只写 Shui 的人设，不写用户偏好。

每日简报：`briefing.enabled`（默认 `false`）打开后，tick leader 会在本地时间 `briefing.morning`（默认 `08:30`）和 `briefing.evening`（默认 `21:00`）把当天简报发进 Shui 对话；每周期窗口 4 小时（晚上不超过 24:00），每天每周期只发一次。`ton assistant brief` 可随时预览或 `--send` 手动发一条（会占掉当天该周期，避免重复）。可用 `ton assistant settings set briefing.enabled=true briefing.morning=08:30 briefing.evening=21:00` 修改。

采集器入库延迟：每轮采集/对端补索引把新写入内容的最新源时间（微信消息时间、邮件 Date 头、Obsidian 文件 mtime）与 KB 索引完成时间之差写入 `~/.ton/agent/collector/ingest-latency.jsonl`；`ton collector status [--json]`、桌面「采集器」和自我迭代 evidence 输出近 7 天 P50/P95/最大值（目标 P95 < 5 分钟）。采集轮次先做节点镜像再对改动根补索引，对端拉取的邮件同一轮即可检索；微信采集后由采集器统一索引一次，不再在同步函数里重复全量 reindex。

## 11. 模型调用

- assistant 内所有文本模型调用都走 pi `AgentSession`，不再有 `completeSimple` 直调路径：
  - Shui 对话 / 后台维护：持久或独立维护会话（`shui-agent-session.ts`、`shui-maintenance.ts`）。
  - triage / 草稿 / 画像抽取：一次性内存会话（`shui-task-agent.ts`），只提供对应的结构化提交工具，不落 session 文件。
- 模型解析复用 `packages/coding-agent/src/core/model-runtime.ts` 的 `ModelRuntime`，按 `agentDir + auth.json/models.json mtime` 缓存 runtime 与 modelRef 解析结果；模型/profile 文件变动后自动失效重建。
- `assistant/models.json` 支持 `agentProfiles.{chat,maintenance,triage,draft,profile,self-review,mood,moment,feedback,memory}`：每项可配 `model`、`thinkingLevel`、`maxTokens`、`timeoutMs`；后台任务角色未设置的字段继承 `maintenance`，再空则用旧字段（chat/maintenance 用 AgentSession 默认模型，triage/draft/profile 用 `triageModel` / `profile.model`）。可用 `ton assistant models set agent.chat.model=deepseek-flash agent.feedback.timeoutMs=30000 ...` 修改。
- 所有 AgentSession 请求仍经过 ton 的 usage-limit 检查（每日 token 上限与 `dailyCostLimit` 全局成本上限），并通过统一 `agent-calls.jsonl` 记录实际消耗。概况里的用量/成本统计（`session-usage.ts`）只统计定时任务、后台维护（`shui-maintenance` 以 `automation` 记账）、tick/triage 等自动化运行；`sessions/` 里只有 `schedule-*` 会话计入，交互式会话列表聊天和 `source=agent` 的工作 Agent 花费都不计入成本。
- triage 单轮最多 1 次 agent 回合；候选超过 30 条时截断（按 urgency/时间排序取前 30），并在 `runs` 里标记 `truncated`。
- triage 没提交有效结果或校验失败时只重试 1 次，第二次 prompt 追加工具提交提示。
- 传输错误或超过 `maxTriageMs` 不重试：本轮进入 fallback，P0/P1 候选按原文展示，其余留到下一轮；原始候选列表写进 `events`，面板里可见。
- 图片生成仍走 Agnes `/images/generations`（`moment.ts` / `portrait.ts`），属于图片服务/工具调用，不是文本模型思考。

## 12. 错误处理与降级

| 场景 | 行为 |
|---|---|
| 单个数据源失败 | 其余照常；`degraded` 列出该 server；退出码 2；其名下条目保活；同一 server 连续 3 轮失败 → 一条 `system` P1 |
| 契约响应非法 / `schema≠1` | 整份响应作废、条目保活；`schema≠1` 的服务器直接跳过；单个非法条目只丢该条并记 warning |
| 禅道鉴权失败 | `authError=true` 立即生成「鉴权失效」P1 系统事项，不等 streak；同一 key 受默认 24h 冷却约束 |
| 数据源 `skipped` | 不算失败：不记 streak、不进 `degraded`、不拉退出码 |
| 模型超时/解析失败 | 解析失败重试 1 次；仍失败则本轮 fallback：P0/P1 按原文展示，其余留到下轮；记录原始候选；连续 3 轮 → 系统事项 |
| DB 锁 | 5s 超时；仍失败则退出码 1，桌面端红点 |
| 桌面端未运行 | 不影响：手动跑 tick 仍可入库，下次启动待办可见 |

## 13. 隐私与安全

- 所有数据只在本地：`state.db` 存各数据源条目的标题、摘要与 `payload` 片段，不外传。
- 发给模型的只有候选摘要（标题、来源、时间、是否需要回复），不整段贴聊天记录或邮件正文；`payload` 里的原文只落本地库。
- 各数据源的 MCP token、归档路径只写在 `~/.ton/agent/mcp.json` 或数据源自己的配置里，绝不进仓库。
- 外部编码 Agent 的 CIFS/危险命令 guard（PATH shims、`$SHELL` wrapper、`TON_DANGER_GUARD`、`TON_GUARD_*` 标记）只作用于该 Agent 的 shell 调用：`ton` CLI 启动时（`guard-shell` 自身除外）剥离从父进程继承的 guard 环境，每次外部 Agent 调用再从干净环境重新注入一份；mirror 的 rsync/ssh 子进程也会再剥离一次。这样部署脚本或定时任务重启出的长驻 daemon 不会把 guard 误用到 ssh/rsync 上（比如节点同步被 CIFS 拦截）。Ton 工作 Agent 需要危险命令 guard 时用一次性 `TON_DANGER_GUARD_ONCE=1` 启动，`ton` CLI 清理环境后在进程内开启 guard，不把标记留给子进程。
- 桌面端不加远程接口，不监听端口；与核心只通过子进程 stdout 通信。

## 14. 测试

- 单元测试（vitest）：策略全分支、状态迁移、按 `(server, stream, item_key)` 去重、`id` 稳定性、关闭条件、ack 幂等，见 `packages/coding-agent/test/assistant.test.ts`。
- 数据源契约测试：用假 MCP caller 覆盖发现与缓存、`schema≠1`、非法条目、`complete`/`fresh` 与 `expires_at` 关闭、`ton_assistant_resolve` 回写及失败不阻塞。
- 回放测试：`test/fixtures/assistant/*.json` 固定候选集，断言 triage 输入构造与输出校验；模型用 faux provider，不打真实 API。
- 端到端（手动）：`--mock` fixture 驱动桌面端（示例见 `test/fixtures/assistant/batch.json`）；真实环境已从 2026-11-13 起直接正式运行，按实际记录校准。
- 时间相关逻辑一律注入 `now`，不直接读系统时间（`--now` 参数用于测试）。

## 15. 开放问题

1. 契约请求的默认窗口（`since=now-72h`、`limit=200`）是否适配所有数据源，按实现方规模校准。
2. 多个契约服务器报同一真实事件时按契约不做跨服务器去重；是否需要提供人工合并/遮盖，等实际出现再定。
3. 「马上做」拉起 TUI 的终端选择：优先 `$TERMINAL`，回退 `xfce4-terminal`。
4. 是否需要在 ton TUI 里常驻一个「助理状态」角标，等 M5 再定。
