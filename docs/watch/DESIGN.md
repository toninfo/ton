# 日志自愈（watch）

通用的日志哨兵，不按来源或错误类型写修复分支：只负责发现「新增日志里有像错误的行」，把片段交给一个带工具的 ton prompt，由它自己决定修什么、怎么修。

## 扫描

- 桌面端每 15 分钟调用一次 `ton watch scan --json`；CLI 先检查 `settings.logWatch`。
- `logWatch.enabled`（默认开）、`logWatch.paths`（默认 `~/.ton/agent/ton-desktop.log`，可加任意日志路径）。
- 每个文件在 `~/.ton/agent/watch/state.json` 记录 inode 和读取偏移，只看上次之后的新增内容；首次见到文件从末尾开始，不回溯历史；轮转/截断时最多回读 64 KB。
- 通用错误信号（不区分来源）：`error/fatal/panic/exception/traceback/failed/failure/timeout/refused/denied/not found/no such file`。命中行带前后各 2 行上下文，最多 40 行 / 16 KB；token/password/secret 等字段会打码。
- 同一批错误按匹配行（不含上下文、去掉数字/长 hex）算签名；同一签名 24 小时内只派发一次。
- 预算：每小时最多 3 次、每天最多 10 次自愈派发；超预算静默跳过。
- 没有新错误、没有命中、签名重复或预算用尽时只推进游标，不调用模型。

## 修复

- `ton watch scan` 把片段写到 `~/.ton/agent/watch/pending/`，detached 启动 `ton watch fix --signature <sig> --excerpt <path>`。
- `fix` 走通用 `auto-task` 执行器：一个带工具的 ton prompt，工作目录是 home，超时 30 分钟，日志在 `~/.ton/agent/watch/runs/`。
- prompt 只给原则：先读相关文件和配置定位根因；能自己修的（依赖、解释器/PATH、脚本、配置、权限、重连/重启 ton 自己的进程）直接修并验证；不改系统级服务/凭据、不发消息、不做不可逆或对外操作；需要用户时输出 `WATCH_RESULT: need_user`。
- agent 在日志末尾输出 `WATCH_RESULT: fixed|nofix|need_user`，可附一行 `WATCH_SUMMARY:`。runner 根据它决定是否通知，不解析具体错误类型。

## 反馈

- `fixed`：P3 待办「已自愈：日志错误」，正文带 summary 和日志路径。
- `need_user`：P2「日志自愈需要你」。
- `nofix`：静默，只在 `watch/state.json` 记录。
- 进程失败/超时：P2「日志自愈失败」。
- 同一签名 24 小时内不重复派发，因此成功通知也按签名去重；`ton watch status [--json]` 可看最近扫描/修复记录。
