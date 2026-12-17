# 定时任务（schedule）

`ton schedule` 让用户在指定时间运行一段 ton prompt，等同到点执行 `ton -p`。它和主动助理的
`due_at/remind`、spc 的 `task_*` 是不同概念：后者是「需要用户知道/处理的承诺」，这里定义的是
「到点执行的动作」。

## 命令

```text
ton schedule add <name> (--cron "0 9 * * 1-5" | --daily 09:00 | --weekly mon-fri 09:00 | --every 2h)
    (--prompt "..." | --prompt-file <path|->) [--cwd DIR] [--model ID] [--thinking LEVEL]
    [--tools LIST|--no-tools] [--approve|--no-approve] [--executor auto|ton|work] [--session-id ID]
    [--timeout-minutes N] [--catch-up-minutes N] [--disabled]
ton schedule list|show|runs|status [--json]
ton schedule update <id|name> ...
ton schedule enable|disable <id|name>
ton schedule remove <id|name> [--force]
ton schedule add <name> --cron ... --script <exe> [--script-arg <arg>...] [--prompt <fallback>]
ton schedule run <id|name> [--detach]
ton schedule repair <run-id> [--detach] [--json]
```

`--json` 时 stdout 只有一行 JSON。`<id|name>` 先按 id、再按唯一 name 解析。

## 两类任务

- **直发 prompt**：一次触发调用一次模型。触发间隔必须 ≥ 1 小时；创建/更新时按未来一年
  实际触发时间校验，`*/30 * * * *`、`--every 30m` 直接拒绝。
- **脚本前置（gated）**：每次触发先跑前置脚本，脚本返回 `send: true` 才调用模型。触发间隔
  最低 1 分钟（cron 的最小粒度），默认固定会话 `schedule-<job-id>`，由 ton 自行压缩上下文。

## 时间

- 5 段 cron：分 时 日 月 周；支持 `*`、`*/n`、`a-b`、`a-b/n`、逗号列表和月份/星期英文缩写。
- 周 0 和 7 都是周日；日和星期同时限制时按标准 cron 的 OR 规则。
- 按本机时区计算并存储为 UTC；DST 由本地时间自然处理。
- 预设会归一化成 cron：`--daily 09:00`、`--weekly mon-fri 09:00`、`--every 2h|1m`
  （分钟需整除 60，小时需整除 24）。

## 前置脚本契约

```text
--script /path/to/check.sh [--script-arg ...]
```

stdin 一次 JSON：

```json
{"schema":1,"job":{"id":"...","name":"..."},"trigger":{"scheduled_for":"...","now":"..."},
 "last":{"status":"ok","finished_at":"..."}}
```

stdout 只输出一个 JSON 对象：

```json
{"send":true,"prompt":"这次发给模型的内容"}
{"send":false,"reason":"没有新邮件"}
```

- 可执行文件直接 spawn，不经过 shell；cwd 为任务配置目录，默认超时 60 秒。
- 退出码非 0、超时或 stdout 不是 JSON → 本次不调用模型，运行状态 `error`。
- `prompt` 可覆盖任务默认 prompt；两者都为空时不调用模型。
- 脚本运行不计入模型调用；只有 `send:true` 才向模型发 prompt。

## 运行语义

- 到点后由 `schedule run-due` 在一个事务里 claim，先推进 `next_run_at`，再启动
  `ton schedule execute <run-id>`；重复调用不会重复执行。
- 迟到在 `catchUpMinutes` 内补跑一次，超过则记 `skipped` 并推进下次。
- 同一任务已有 `queued/running` 时跳过本轮；全局最多同时启动 3 个任务。
- 自动 prompt 调用全局上限：滚动 60 分钟最多 20 次。cap 只拦截模型调用，gate 脚本仍会运行；
  `send:true` 时若额度已满，该次运行记 `capped`。手动 `schedule run` 完全绕过频率和预算限制，
  且不计入 20 次。
- 直发任务默认 `--no-session`；gated 任务默认固定会话 `schedule-<job-id>`。两者默认
  `--no-approve`，同一任务不会并发写同一会话。
- `--executor auto|ton|work` 选择执行者（默认 `auto`）：`auto` 先把任务交给内置 ton agent（无工具）
  自主判断自己完成还是交给工作 Agent；`ton` 强制内置 `ton -p`；`work` 强制交给 ton 设置里的
  工作 Agent（`codingAgent`，如 Claude Code），每次运行时按当前设置解析。旧参数
  `--work-agent` / `--no-work-agent` 仍兼容（分别等价 `work` / `ton`）。
- 子进程用 `-p` 文本模式运行，超时用进程组 kill；退出码 0 为 `ok`，非 0 为 `failed`。
- 任务只在 Ton Desk 运行时执行。桌面每约一分钟调用一次 `run-due`；桌面退出即暂停。

## 失败修复

- 自动 run 失败（`failed` / `timeout` / `error`）后，桌面在拿到 `run-due` 的 `failures` 时调用
  `ton schedule repair <run-id> --detach`，不再直接通知用户。
- 修复逻辑在通用的 `auto-task` 执行器里（spawn ton prompt、日志、超时、完成通知），schedule 只负责
  把失败上下文交给它，不是写死在 schedule 里的分支。修复是一次带工具的 ton prompt，工作目录为任务 `cwd`：它先读日志和配置定位根因，能自己修的
  （依赖、解释器/PATH、脚本或配置写错、权限、cwd、命令参数）直接修并验证；需要用户本人处理
  （短信、密码、账号风控、外部系统）或修不好时，才调用 `ton assistant notify`
  （key `schedule-repair-<run-id>`）。
- 预算：同一 run 只修一次；同一任务每天最多 3 次；超预算时直接发失败提醒。修复进程有
  `job.timeoutSeconds` 超时，日志在 `~/.ton/agent/schedule/repairs/<run-id>.log`。
- 修复成功后写一条低优先级（P3）完成通知，失败或超时写 P2 失败通知；gate 的 `send:false`/`capped`
  不是失败，不触发修复。

## 本机脚本

前置脚本统一放在 `~/.ton/agent/schedule/scripts/`，按任务命名；脚本参数通过 `--script-arg` 传入。
需要把执行结果推到气泡时，在 prompt 里让模型调用通用命令：

```bash
ton assistant notify --title "Ton 反馈" --body "<一句话摘要>" --context "ton.ren 新反馈 N 条" \
  --key "feedback-<id>" --source ton-feedback --ref "<id>" --untrusted
```

`assistant notify` 只写一条 `ton/notify` 收件箱条目，下一次 `tick` 按现有气泡策略展示；schedule
runner 不包含任何通知专用逻辑。

## 文件与日志

- `~/.ton/agent/schedule/state.db`：任务定义与运行记录（WAL）。
- `~/.ton/agent/schedule/runs/<job-id>/<run-id>.{out,err}.log`：完整输出，目录 0700、文件 0600。
- `~/.ton/agent/schedule/repairs/<run-id>.log`：失败修复过程的输出。
- 运行记录只保存真正发起 prompt 的 run，以及失败/超时的 run；gate 返回 `send:false` 或额度
  `capped` 的检查不落 run，只更新任务的「上次检查/原因」。
- 数据库保留最后 16 KB 输出；日志每路最多 5 MB；运行记录保留 30 天或每任务最近 100 次，
  `run-due` 每天自动清理一次（含日志文件）。

## 与主动助理的边界

- schedule 自身不修改 assistant `state.db`、`AssistantSettings` 或 `ton_assistant_items`。
- 定时任务结果默认不进收件箱/气泡，只在桌面「定时」页查看运行记录；需要时由 prompt 显式调用
  通用命令 `ton assistant notify` 写入收件箱，再由下一次 tick 按现有气泡策略展示。
- spc 的 `task_add` 到期提醒仍由主动助理处理；需要「到点执行」时使用 schedule。
