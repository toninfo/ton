import chalk from "chalk";
import { APP_NAME, CONFIG_DIR_NAME } from "../../../config.ts";

export const HELP = `${chalk.bold("Usage:")}
  ${APP_NAME} assistant tick [--json] [--mock <file>] [--now <iso>] [--force] [--trigger <name>]
  ${APP_NAME} assistant daemon run|start|stop|status [--json]   (常驻 tick 循环；桌面会自动回退)
  ${APP_NAME} assistant maintenance [--force] [--large-days <n>] [--json]   (清理/optimize/checkpoint/VACUUM)
  ${APP_NAME} assistant mail accounts | verify [--account <name|email>] | sent [--limit <n>] [--json]
  ${APP_NAME} assistant mail send --to <a,b> [--cc <a,b>] --subject <text> --body <text> [--item <id>] [--dedupe-key <key>] [--reply] [--in-reply-to <message-id>] [--reason <why safe>] [--account <name>] [--json]
  ${APP_NAME} assistant inbox [--json] [--history [--limit <n>] [--offset <n>]]
  ${APP_NAME} assistant activity [--limit <n>] [--before <event_id>] [--json]
  ${APP_NAME} assistant flow <id> [--limit <n>] [--json]   同一任务的通知时间线
  ${APP_NAME} assistant ack <id...> [--state later|muted|done|working|reported] [--for <duration>] [--reason <text>]   (批量；一次最多 200 个)
  ${APP_NAME} assistant act <id> [--action reply_draft|open_zentao|open] [--hint <text>]
  ${APP_NAME} assistant approve <id> [--always] [--json]   (确认高风险操作并继续；--always 以后同类直接放行)
  ${APP_NAME} assistant approval-rules list | remove <id> [--json]   (查看/删除「以后直接放行」规则)
  ${APP_NAME} assistant reject <id> [--reason <text>] [--json]
  ${APP_NAME} assistant retry <id> [--json]     (重新运行编码代理任务)
  ${APP_NAME} assistant stop <id> [--json]      (停止正在运行的工作代理，保留日志和中间结果)
  ${APP_NAME} assistant note <id> --status progress|done|blocked|failed|verifying|waiting_user --message <text> [--evidence <text>] [--approval] [--used-rule <id>...] [--follow-up <2h|12h|tomorrow>] [--json]
  ${APP_NAME} assistant verify <id> [--json]   (验收工作 Agent 的 done 回报)
  ${APP_NAME} assistant verify-decision <id> --decision continue|accept|close [--json]   (验收失败后的下一步)
  ${APP_NAME} assistant answer <id> --text <回答>     (回答代理的提问并继续处理)
  ${APP_NAME} assistant logs <id> [--lines <n>] [--json]   (看自动任务的代理日志)
  ${APP_NAME} assistant auto <id> [--detach] [--json]   本地自动完成/准备一条事项
  ${APP_NAME} assistant notify --title <text> --body <text> [--context <text>] [--urgency P0|P1|P2|P3]
      [--key <id>] [--ref <text>] [--source <text>] [--untrusted] [--bubble] [--json]
  ${APP_NAME} assistant skip <id...>             (跳过本次气泡，下一轮轮询再提醒)
  ${APP_NAME} assistant suppress list|rm <id>    (查看/删除「不是我的事」抑制规则)
  ${APP_NAME} assistant beat <id>               (终端包装脚本每 5 分钟一次：编码代理还活着)
  ${APP_NAME} assistant dismiss <id>            (不是我的事：通知来源取消这条并归档卡片)
  ${APP_NAME} assistant delete <item|activity|run> <id...>   (批量删除；一次最多 200 个)
  ${APP_NAME} assistant status [--json]
  ${APP_NAME} assistant doctor [--json]        (also: ${APP_NAME} doctor)
  ${APP_NAME} assistant contract check [<server>] [--json]   (立即探测每个数据源)
  ${APP_NAME} assistant contract --schema [items|resolve]    (打印契约 JSON Schema)
  ${APP_NAME} assistant pause --for <30m|1h|today|tomorrow|duration>
  ${APP_NAME} assistant resume
  ${APP_NAME} assistant runs [--limit <n>] [--offset <n>] [--all] [--json]
  ${APP_NAME} assistant trace <id> [--json]
  ${APP_NAME} assistant stats [--days <n>] [--json]
  ${APP_NAME} assistant usage [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>] [--days <n>] [--json]
  ${APP_NAME} assistant usage limits [show|set <json>] [--json]   (分模型 tokens 日上限)
  ${APP_NAME} assistant identity [show] | identity set --text <text>|--file <path> | identity reset
  ${APP_NAME} assistant profile [show] | status | analyze [--full] [--detach] [--json]
  ${APP_NAME} assistant profile history | rollback <id> | pause | resume
  ${APP_NAME} assistant self [show] | memory | remember --text <text> [--kind <kind>] | forget --id <id> | review | micro-review --text <text> [--reply <text>] | consolidate | evolution | digest | rules [remove approval|ignore|experience <id>] | snapshots [category] | snapshot [category] | restore <category> [name|latest] | backup [--out <zip>] | restore-backup <zip> [--apply] | log | calls [--limit <n>] [--json]
  ${APP_NAME} assistant models [show] | set key=value ... [--json]
  ${APP_NAME} assistant portrait [show] | prompt | refresh [--mood <text>] [--fresh] | data [--json]
  ${APP_NAME} assistant support-mcp show|status|traces|add|update|rotate|remove|set|start|stop|serve [--json]
  ${APP_NAME} assistant web show|status|set|pair|devices|rename|remove|start|stop|serve [--json]   (iPhone 局域网聊天、配对与锁屏推送)
  ${APP_NAME} assistant moment [show] | history [--limit 20] [--offset 0] | reply --id <id> --text <text> | replies [--id <id>] | refresh [--detach] [--json]   (此刻状态、自述时间轴与留言回复)
  ${APP_NAME} assistant chat [history] [--limit <n>] [--before <id>] | search --query <text> | send --text <text> [--quote <id>] [--attach <id>]... | cancel | upload --name <file> [--file <path>] [--mime <mime>] | ask <item> --text <text> | read | unread | archived | clear | delete --id <id> | attachment --id <id> | attachment-save --id <id> [--json]   (和助理直接对话；upload 用 --file 或 stdin 的 base64 内容)
  ${APP_NAME} assistant followup [list [--all]] | next [--job <id>] [--after-minutes <n>] [--at <iso>] [--note <text>] [--json]   (承诺回访：查看回访任务与安排下一次，最多 2 次)
  ${APP_NAME} assistant brief [morning|evening] [--now <iso>] [--send] [--json]   (每日简报：到期/待拍板/待回执；--send 发到对话)
  ${APP_NAME} assistant chase [list | draft <id> | send <id> [--to <email>]] [--now <iso>] [--json]   (替你追单：待回执核对回复、催办文案、内部邮件催办)
  ${APP_NAME} assistant review [--auto] [--limit <n>] [--dry-run] [--json]   (逐条复查待办)
  ${APP_NAME} assistant agents [--refresh] [--json]   (检测本机工作 Agent)
  ${APP_NAME} assistant settings [--json]      (读 settings.json)
  ${APP_NAME} assistant settings set key=value ...   (如 zentao.taskDueHours=24)

Proactive assistant: every ~15 minutes the desktop shell runs \`tick\`, which probes every data source,
asks a cheap model whether anything is worth interrupting for, and returns a batch of cards.
Sources are auto-detected from mcp.json, no configuration: any MCP server exposing the
\`ton_assistant_items\` tool (contract: docs/assistant/CONTRACT.md) is a data source, a server with
Zentao's tools is parsed as Zentao, and ton's own archive knowledge base always takes part. Before
the cards are shown, ton already does what it can: Zentao items go to the coding agent (Claude Code
by default, which judges what it can do or prepare), and conversations or urgent mail get a ready
reply draft. Low-risk internal reminder/sync mail may be sent autonomously after the assistant's own risk assessment; duplicate sends are suppressed and logged.

Runtime files: ~/${CONFIG_DIR_NAME}/agent/assistant/ (settings.json, identity.md, profile/, state.db)

Exit codes: 0 ok, 1 fatal, 2 degraded (some source failed), 3 skipped (paused / quiet hours)
Durations: 30m, 2h, 3d, today, tonight, tomorrow`;

export const HELP_HINT = chalk.dim(`Use "${APP_NAME} assistant --help" for usage.`);
