# Ton Desk（Tauri）

## 1. 定位

常驻的「提醒壳」：管定时、托盘、窗口和按键。不做业务判断，不写数据库。

选 Tauri 而不是 Electron 的原因只有一个：常驻程序不能占几百 MB 内存。目标空闲内存 < 80 MB（不含 WebView），开面板时 < 180 MB。

## 2. 技术栈与依赖

- Tauri v2（Rust），Web 前端用原生 HTML/CSS/TS，不引框架。
- Rust 1.77+（本机 1.97 已验证）。
- 系统依赖（Debian/Ubuntu）：

```bash
sudo apt install -y libwebkit2gtk-4.1-dev build-essential curl wget file \
  libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev
```

> `librsvg2-dev` 本机缺失，M0 第一件事就是装它。

- Rust crate：
  - `tauri` 2
  - `tauri-plugin-autostart` 2
  - `tauri-plugin-single-instance` 2
  - `serde` / `serde_json`
  - `tokio`（timer、子进程）
  - `rand`
  - `gtk` 0.18（Tauri 底层同一份，用来拿 workarea 和窗口 hint）
  - `x11rb`（可选，M5 做全屏检测时用；先用 `xprop` 子进程也行）

不引入 `tauri-plugin-shell`：spawn `ton` 用 `std::process::Command`，参数写死，避免额外权限面。

## 3. 目录

```text
packages/desktop/
  package.json                 @tauri-apps/cli 脚本
  ui/                          前端资源，无构建步骤；改完要重新 cargo build 才生效
    bubble.html / bubble.css / bubble.js
    panel.html / panel.css / panel.js
    common.js
  src-tauri/
    Cargo.toml
    tauri.conf.json
    src/main.rs                入口、托盘、插件
    src/scheduler.rs           按 tickMinutes 循环（默认 15 分钟）+ 抖动 + 子进程 + 超时
    src/bubble.rs              气泡窗口创建/定位/收起
    src/panel.rs               待办面板窗口
    src/position.rs            多屏与 workarea
    src/platform.rs            合成器/全屏/锁屏/空闲探测
    src/ipc.rs                 前端命令（ack/act/hover/assistant_state）
    src/state.rs / ton.rs / tray.rs
    icons/
```

前端没有打包器：`tauri.conf.json` 的 `frontendDist` 直接指向 `../ui`，资源在编译时嵌入二进制。改 HTML/CSS/JS 后必须重新编译 Rust，`cargo run` 热重载不适用于这些文件。

## 4. 进程模型与定时

```text
main (tokio)
 ├─ tray
 ├─ scheduler loop: every tickMinutes (default 15) + 0–5min jitter
 │    └─ Command::new(ton).args(["assistant","tick","--json"])
 │         timeout 120s → parse stdout → emit event to webview
 ├─ schedule loop: every ≤60s or schedule_wake
 │    └─ Command::new(ton).args(["schedule","run-due","--json"])
 └─ window manager: 按需创建 bubble/panel webview
```

要点：

- **周期**：`tickMinutes` 来自 `ton assistant status --json` 的 `desktop.tickMinutes`（默认 15）；status 尚未回来或字段缺失时才退回 30。改 `settings.tickMinutes` 不需要重启桌面端，下一轮 `status` 刷新后生效。
- **抖动**：`tickMinutes + rand(0..5min)`，避免整点与系统任务撞车。
- **单实例**：`tauri-plugin-single-instance`，第二个实例启动时唤起面板而不是再开一个定时器。
- **超时**：`tokio::time::timeout`；超时视为失败，不弹窗，托盘变红。
- **退出码**：`0` 正常；`2` 降级（展示 + 托盘黄）；`3` 暂停中/静默时段（不弹窗）；其他（1、超时、解析失败）= 红。
- **二进制发现顺序**：`$TON_BIN` → `PATH` 里的 `ton` → `node <repo>/packages/coding-agent/dist/cli.js`（开发模式）。
- **崩溃恢复**：两个 scheduler 循环都永不 panic 退出；单轮异常记日志，下一轮继续。进程本身交给桌面环境的自启（`~/.config/autostart/ton-desktop.desktop`）。
- **定时任务**：`schedule` 循环只调用 CLI 的 `run-due`，不碰数据库；面板编辑会 `notify_one` 提前唤醒，否则最多睡 60 秒。桌面退出时定时任务暂停。
- **日志自愈**：`watch` 循环每 15 分钟调用 `ton watch scan --json`，由 CLI 读 `settings.logWatch.paths` 的新增日志；有错误时派 detached 修复，预算和签名去重都在 CLI。
- **运行态**：每轮 tick 开始时把 `running=true`、`started_at_ms` 写进 `Shared` 并 emit Tauri 事件 `assistant-state`；结束时写 `running=false`、`last_finished_at_ms`、`last_exit_code/decision/reason` 再 emit。这是内存状态，不进 state.db；持久历史看 `runs` 与 `activity`。面板打开时用 `assistant_state` 命令补快照。

## 5. 窗口规格

| 项 | 值 |
|---|---|
| 宽 | 720 px（CSS 像素；贴顶/底边时尾巴条再加 30 px 高，贴左/右边时加在宽上） |
| 高 | 正文按内容自适应，160–800 px（CSS 像素，不含尾巴条）；不设大下限，短内容也保持四边留白一致 |
| 圆角 | 30 px |
| 尾巴 | 厚 30 px、底宽 54 px；两侧从底边以水平切线内收，升到半径 9 px 的圆帽，尖端没有尖角、底边没有折角（`TAIL_CAP`/`TAIL_FLARE`/`TAIL_SHOULDER`），位置沿边 20%–80% |
| 背景 | 深色 `#14171a` 不透明；有合成器时改为 `rgba(20,23,26,0.96)` |
| 边框 | 1.4 px `rgba(255,255,255,0.10)` |
| 阴影 | 无（窗口止于尾巴尖端，阴影会被裁成尾巴条上的暗带、把尾巴形状盖住） |
| 卡片数 | 1–3 张，超出进待办 |
| 距屏幕边 | 尾巴尖端贴着工作区边缘；其余方向留 24 px |
| 出现 | 先在尾巴落点亮一个带同一条尾巴的小气泡（80×72 本体 + logo 红呼吸灯，10 s），再原地变形放大成整张气泡 |
| 放大动画 | 460 ms `cubic-bezier(0.16, 1, 0.3, 1)`：本体从 80×72 连续长成整张纸面，尾巴全程不动 |
| 自动关闭 | 60 秒无响应（指针移动/进入、点击、按键、输入、聚焦、滚动）后滑出关闭；正在处理的卡片顺延；关闭不重置提醒冷却（`collapseMinutes` / `p0MaxMinutes` 为遗留配置，气泡不再读取） |
| 处理完即关 | 最后一张卡片处理完立刻滑出 |

尺寸单位：页面按 CSS 像素排版，并把内容高度和 `window.devicePixelRatio` 报给 `bubble_resize`；
桌面端按 `物理像素 = CSS 像素 × devicePixelRatio` 设置窗口大小与位置，首次弹窗在页面回报前用
`gtk-xft-dpi` 预置同一比值（`TON_DESKTOP_DPR` 可覆盖，调试用）。

**不要用 GTK/GDK 的 `scale_factor`**：Xft-DPI 桌面上它是 1，而 WebKit 实际按 `Xft/DPI ÷ 96`
缩放（本机 125 dpi → 1.302），用它算窗口会短 30%，第三张卡片被裁掉。**也不要用
`window.inner_size() ÷ innerWidth` 反推**：Linux 上 `inner_size()` 返回上一次 `set_size` 的请求
值（tao 缓存逻辑尺寸再乘 GDK 的 `scale_factor`，同样是 1），实测 X 窗口 875 px 时它报 640，
反推出的比值 0.95 会让窗口再缩一圈。

窗口属性（`bubble.rs::window()` 的 `WebviewWindowBuilder`；`tauri.conf.json` 里没有静态窗口）：

```rust
WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("bubble.html".into()))
    .title("ton")
    .inner_size(position::WIDTH, DEFAULT_HEIGHT)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(false)
    .visible(false)
    .shadow(false)
```

**有合成器就走透明**：`transparent(true)` 在 macOS 或 `Shared::composited()` 为真时加上（启动时在主线程按 `gdk_screen_is_composited` 判定，本机 xfwm4 为真，见 §9）。此时窗口是 32 位 ARGB，页面画的轮廓自带抗锯齿，圆角和尾巴边缘平滑。没有合成器时退回不透明的 24 位窗口 + XShape 裁形（二值边缘，会有锯齿）。`TON_DESKTOP_COMPOSITED=0|1` 可强制覆盖。

GTK 层：

```rust
use_root_visual(&gtk_window);  // 见 §9，必须在 realize 之前
gtk_window.set_accept_focus(false);
gtk_window.set_focus_on_map(false);
gtk_window.set_skip_taskbar_hint(true);
gtk_window.set_skip_pager_hint(true);
gtk_window.set_keep_above(true);
gtk_window.set_type_hint(gdk::WindowTypeHint::Notification);
```

`visible: false` 创建，定位完成后再 `show()`，否则会先在 (0,0) 闪一下。

**不要设 `resizable(false)`**：GTK 把「不可缩放」实现成把 `WM_NORMAL_HINTS` 的 min/max 钉成子控件的自然尺寸，
而 WebKitGTK 上报的自然尺寸就是页面当前布局高度，等于窗口当时的高度。第一次按内容 `set_size` 之后提示
就被钉住，之后 WM 把每次缩放钳回旧值：Bottom 边气泡删掉一张卡时，位置已按新高度下移、窗口却没变矮，
下半截就挂到屏幕外（实测卡在 938x460，页面要的是 938x276，`xprop WM_NORMAL_HINTS` 可见 min=max）。
窗口无边框、不获焦点、尺寸每次由内容重设；拖动由页面手势 + `bubble_drag_*` 命令接管（见 §6.1），
仍然不抢焦点。

## 6. 位置与多屏

- 目标屏：鼠标所在屏（`display.monitor_at_point(cursor)`）。
- 可用区：`monitor.workarea()`，已扣掉面板/任务栏。不要用 `monitor.geometry()`。
- 随机：四个边随机选一个，沿边随机偏移；避开鼠标 80 px 内；同一屏连续两次不选同一条边。
- 贴边方向决定气泡尾巴朝向（尾巴指向屏幕边）。
- 越界钳制：窗口矩形必须完整落在 workarea 内，放不下就缩高度。
- HiDPI：Tauri 的 `work_area()`/`cursor_position()` 是物理像素，页面和 `position.rs` 是 CSS 像素；两者之间的唯一换算是 WebView 的 `devicePixelRatio`（见 §5）。不要用 `monitor.scale_factor()` 换算，它在 Xft-DPI 桌面上不等于 WebKit 的缩放比。

### 6.1 拖动与自由位置

- 按卡片空白处拖动（按钮/输入框/链接/滚动条/代码块不触发）；小气泡按中间圆点拖动。移动超过 4px 才进入拖动；拖完 350ms 内的 `click` 和双击跳过都被抑制。
- 页面只在 pointerdown 时上报一次 client 坐标；热路径由 Rust 每帧读 `cursor_position()`（物理像素）换算成 CSS 像素，避免窗口在指针下移动造成坐标反馈。
- 放置模型：`Placement::Edge { edge, along }` 或 `Placement::Free { x, y }`。贴边时窗口含 30px 尾巴条、尾巴尖端贴 workarea 边；自由时窗口就是本体、无尾巴。
- 吸附：距边 40px 内进入，当前边放宽到 56px 才退出（滞回）；允许跨显示器，按指针所在屏的 workarea 计算。
- 拖动只对当前气泡生效，不持久化；下一批通知重新按 §6 随机选边。
- 拖动小气泡时 10s 呼吸计时暂停，松手后继续剩余时间；计时结束按当前位置展开。
- 拖动期间 `settle()` 直接返回，松手 80ms 后再校正 WM 漂移。

## 7. 视觉

- 深色、与助理面板同一套色板：气泡底 `#14171a`（有合成器时 96% 不透明），卡片直接落在纸面上（无底色、无边框，相邻卡片之间一条 `rgba(255,255,255,0.08)` 分隔线），文字 `#e8eaed`、次要 `#9aa0a6`、主色 `#60a5fa`、品牌红 `#b7151f`（呼吸灯）。紧急度用标题行前一颗 8px 圆点：P0 红 `#ef4444`、P1 橙 `#f59e0b`、P2 蓝 `#3b82f6`、P3 灰 `#6b7280`。
- 头部：紧急度圆点 + 来源徽标（取 `source_label`：服务器名；已知 stream 用人类名，如微信/邮件/承诺/禅道，未知则回落服务器名；`rgba(255,255,255,0.06)` 胶囊）+ 上下文 + 相对时间（「3 小时前」，12px `#8a9199`）。
- 标题最多两行 17px 600（字距 -0.01em）；`why` 最多三行 14px 次要色 `#9aa0a6`。
- 卡片悬停时一层很淡的白 `rgba(255,255,255,0.035)`；卡片区滚动条是 6px 圆角细条。
- 操作收成卡片右下角一排无边框图标（34px 热区，静息无底色，悬停一层很淡的白），从左到右：马上做（闪电，主色 `#60a5fa`）、知道了（对勾）、别再说了（斜杠铃铛）、删除（垃圾桶，墓碑删除，之后同一来源键不会再出现）、⋯（更多菜单）。图标是内联 SVG（`bubble.js::icon`），都带 `title` 提示。
- 没有 footer 行：卡片区四边 padding 一致（16px），尾巴中间（沿尾巴出去一半）一个 5px 小圆点（26px 圆形热区），默认透明，悬停才显色；四条边都跟着尾巴走；点开朝纸面内侧弹出深色圆角菜单（`#1e2329`）：全部知道了（2 小时后再提醒）、暂停 1 / 2 / 4 小时。点菜单外或按 Esc 关闭菜单。
- 轮廓：整张气泡（圆角本体 + 圆帽尾巴）是页面里一条 SVG path（`#silhouette`）填色。有合成器时它就是唯一可见的轮廓（浏览器抗锯齿）；没有合成器时 X11 窗口再按同一条轮廓 XShape 裁形。两边共用 `TAIL`/`TAIL_WIDTH`/`TAIL_CAP`/`TAIL_FLARE`/`TAIL_SHOULDER`/`RADIUS`，改一边必须同步另一边（`position.rs`、`bubble.js`、`platform.rs` 三处）。
- 出现动效：窗口**从头到尾就是整张气泡的矩形**，位置由尾巴尖的屏幕坐标钉住（`position::tail_screen` / `place`），页面只换轮廓——先在尾巴上画一个 80×72 的小本体（同一套圆角与尾巴），里面是 logo 红呼吸灯（内核缩放 0.76–1.24，光晕同步起伏，两道错峰扩散的圆环，2.8 s 一轮），本体自己也沿纵深 56–72 px 起伏，`BREATH` 10 s；收到 `phase: grown` 后 `bubble.js` 每帧把本体从 80×72 连续插值到整张纸面（460 ms，`cubic-bezier(0.16,1,0.3,1)`），尾巴的路径和坐标完全不变。页面不换类、不缩放整层，所以视觉上只有「小气泡被吹大」，没有一隐一现。
- 窗口在呼吸阶段就已是纸面大小；页面在 `breath`/`grow` 期间给 `#cards`、`#more` 设 `pointer-events:none`，避免透明卡片截获小气泡拖动。有合成器时窗口矩形仍会接收指针事件（不再设空 input shape）；没有合成器时 XShape 裁形是可见/输入区域。
- 自由模式：页面画无尾圆角矩形（`roundRect`），XShape 用 `Edge::Top` + `tail=0` + 居中 `offset` 裁同一条轮廓；`#more` 移到底部居中，呼吸/展开的小气泡居中显示。
- 动画只动轮廓、`transform` 和 `opacity`；收起仍是窗口滑出（180ms），呼吸阶段收起不滑（小气泡本来就在边上）。
- 处理完最后一张卡片立刻 `bubble_close` 滑出。

## 8. 交互

### 拖动

- 卡片空白处按住拖动整个气泡；按钮、输入、链接、滚动条不触发。
- 小气泡（呼吸态）按中间的圆点拖动；拖动时呼吸计时暂停，松手后继续。
- 靠近屏幕边缘自动吸附并显示尾巴；拖离边缘变成无尾浮动卡片；可跨显示器。
- 拖完不会误触卡片按钮，也不会触发小气泡的双击跳过。

### 按钮

| 位置 | 按钮 | 行为 |
|---|---|---|
| 卡片图标 | 马上做（闪电） | `ack --state working` → `act`；卡片展开结果区（草稿/终端已拉起/需要人工） |
| 卡片图标 | 知道了（对勾） | `ack --state later --for 2h`；卡片 180ms 收起 |
| 卡片图标 | 删除（垃圾桶） | `delete item <id>`；墓碑删除，卡片立即消失，不会重新出现 |
| 卡片图标 | ⋯ | 展开菜单：已处理 / 推迟今晚 / 推迟明天 / 复制回复 / 打开来源 / 不是我的事 |
| 窗口右下圆点菜单 | 全部知道了（2 小时后再提醒） | 对 batch 全量 `later` |
| 窗口右下圆点菜单 | 暂停 1 / 2 / 4 小时 | `pause --for 1h` / `2h` / `4h`，成功后关窗 |

- 「不是我的事」只在来源实现了 `ton_assistant_resolve` 时显示：本地 `done/not_mine`，并回写 `cancel`。禅道适配器不支持写回，按钮直接隐藏（对这类来源「删除」更彻底，会留本地墓碑）。
- 所有操作先本地置灰防重复点击，命令返回后再更新文案。
- 命令失败：卡片红边 + 「操作失败，重试」，不关闭窗口。

### 计时

- 每个窗口一个 60 秒 deadline；任何用户响应（指针进入/移动、点击、按键、输入、聚焦、滚动）都重置计时；正在处理的卡片（`busy`）到期时顺延。
- 新批次到达且当前窗口未满 3 张卡：追加卡片并重置 deadline。
- 到点：窗口滑回屏幕外（180ms）→ `hide()` → 5 分钟后销毁 webview。关闭**不**清 `notified_at`：事项留在待办，仍按 `cooldownHours`（默认 24 小时）冷却，不会下一轮立刻重复弹；手动双击小气泡的 `skip` 才会清掉提醒标记并在下一轮重新判断。
- 关闭按钮不存在；只能用按钮、`Esc`（等同「知道了」）或点托盘收起。

### 列表页（待办 / 历史 / 动态 / 定时 / 日志）

- 按钮默认图标优先：保存、删除、编辑、运行、启停、重试、详情等只用图标 + tooltip（`title`/`aria-label`）；只有语义无法用图标表达的动作（稍后 2 小时、不是我的事、批量选择）保留文字。

- 顶部主标签只放 `概况 / 对话 / 工作台`，右上角语言切换后是设置齿轮图标（停留设置页时高亮）。「工作台」内用二级标签切换 `待办 / 汇报 / 定时 / 采集器 / 知识库`，支持左右方向键（焦点不在输入框/选择框时）循环切换；待办有未读时工作台主标签和其内部待办二级标签都显示红点。`历史`、`日志`收进概况「运行状态」下方的一行入口，不常看不占标签位；进入后有「← 概况」返回条。
- 每页 50 条。历史、日志用 `--offset` 翻页；动态「加载更多」提高 `--limit` 后整页重取并按事项重新分组，避免轮询插入新事件时重复或跳条。
- 待办、历史、动态各有一个搜索框：输入后回车，按标题/why/来源/事件内容过滤（历史与动态走 `--query`，服务端过滤后再分页）。
- 同一任务的多条气泡通知按 `ref` 合并成一张流程卡：最新消息用打字机效果显示，下面追加最近几条历史；工作代理结束时直接用它终态 `done` note 的正文作为摘要（没有回写才显示「看动态」兜底），「看详情」打开汇报页，一个「收到」批量确认该任务的全部通知。审批卡显示「确认执行 / 拒绝」，提问卡显示「回复」。
- 需确认的高风险事项在标题旁显示「需确认」，卡片操作变成「确认执行 / 拒绝 / 删除」；气泡卡片同样显示确认（两段点击）和拒绝按钮。确认执行会重新派发，拒绝停在待办。
- 动态页顶部两个 24 小时数字可点：点击按 `kind=agent|draft, trigger=auto, hours=24` 过滤列表，再点一次取消；「失败 N / 跳过 N」子链接追加状态筛选。筛选或加载更多时先显示「加载中…」。
- 列表按事项聚合成一张工作卡：标题、状态、最近回写/验收、重试次数；不强制三阶段，有回写显示回写，有验收显示验收，什么都没有才显示「已派发/没有回写」。逐次尝试和阶段细节放在「查看过程」。
- 工作卡的「查看过程」展开逐次尝试：派发参数、代理回写、用户回答、心跳次数、验收结论，以及执行/验收日志尾部；原始事件折叠在最后。
- 工具栏：`选择` 进入多选（卡片前置复选框），`全选已加载` / `取消全选`，待办页的 `已处理所选`，`删除所选 (N)`，`退出选择`。每张卡也有单独的 `删除`。
- 删除与批量处理都是两段确认：第一次点击变成 `确认删除/处理 N 项？`，3 秒内再点才执行；无模态框。
- 调用 `ton assistant delete item|activity|run`，按 200 个一批；toast 汇总 `已删除 N 项`，有跳过时附 `跳过 M 项`（执行中的代理、已删除、未知 id）。
- 批量处理调用 `ton assistant ack --state done <ids...>`，同样按 200 个一批；toast 汇总 `已处理 N 项`，跳过原因有未知、已删除、重复、没有变化。
- 语义：事项删除留墓碑（不再出现，也不会被下一轮探测重建）；动态删除是隐藏（note、心跳、对账、去重语义不变，轨迹里仍能看到）；日志是硬删行。
- 选择模式、已加载多页动态或有展开的「查看过程」时，轮询和 `assistant-state` 只原地刷新顶部状态条，不整页重建，避免清掉已加载页、勾选和展开的轨迹。
- 面板自己刷新：每轮 tick 开始/结束（`assistant-state`）与窗口重新获得焦点时，`待办`/`概况`/`动态` 整页重取；`设置` 不重绘（保留未保存的文本），`历史`/`日志` 保留翻页状态，`定时` 在表单未编辑时每 15 秒刷新。「刷新」只负责触发，不再用固定 8 秒定时器盲刷。
- 「定时」页管理 `ton schedule` 任务：列表、新建/编辑、启用/停用、立即运行、删除和最近运行输出。Rust 只每约一分钟调用 `ton schedule run-due --json`，任务定义、claim 和执行都在 CLI；任务只在桌面运行时执行。
- `Esc` 先让输入框失焦，再按一次关闭面板。关闭 = 隐藏 webview（保留页面状态），窗口位置与大小写入 `~/.ton/agent/panel-window.json`；隐藏 2 小时未再打开才销毁，下次打开若左上角仍落在某个显示器内就还原，否则居中。
- 日志默认只看有内容的运行：`silent`、无 error 且没有事件的空探测不进列表，底部一行「另有 N 次没有新内容（最近 HH:mm）· 显示全部」可展开全量，离开标签页复位。
- 头部显示待办总数（`待办 N`，为零时「没有待办」），含稍后与静默的条目；托盘红点只数真正需要处理的 `reported + working`。后面照旧跟暂停至。
- 顶栏右侧：`刷新`（立即检查新消息）和 `暂停`。点 `暂停` 弹出 1–8 小时选择；暂停期间同一个按钮显示 `恢复`（绿色），点一下直接恢复，不再有独立的恢复按钮。
- 概况先列「正在执行」：运行中的编码代理逐条给出标题、状态、已运行时长与最新进展，底部「查看动态」跳动态页；没有运行中的代理时不显示该分组。编码代理工作卡在「查看过程」旁有「重新运行」，成功/失败/被卡住的任务都可重跑（运行中的不显示）；代理自己回写 `done` 时待办自动关为已处理（包装脚本的退出码回写不会）。定时任务失败先由桌面触发一次自动修复，修复不了才转成待办提醒。
- 概况里的助理形象照双击（或聚焦后按 Enter/空格）直接进入「对话」页。
- 「对话」页直接和 Shui 聊天：顶部显示「Shui 此刻」状态条（当前自述头像、心情和正在做什么，右侧「查看自述」回概况）；输入框上方在有未回答的问题或后台任务时显示「有 N 个问题等你回复 / N 个任务正在执行」提示条，点击定位对应消息；Shui 的消息头像和空状态头像沿用当前自述形象（点击可看大图）；气泡界面、进入页面自动聚焦输入框并滚到底部、Enter 发送 / Shift+Enter 换行，等待回复时显示打字指示；滚动查看历史时会显示「↓ 最新消息 / N 条新消息」按钮，点击回到底部；会话头像随当前自述更新（状态变化或低频刷新）；快捷键：Ctrl/Cmd+End 跳到最新消息并恢复自动跟随，Ctrl/Cmd+Home 跳到顶部，PageUp/PageDown 上下翻页；Shui 的消息和后台任务结果会渲染 Markdown（标题、加粗、行内/代码块、表格、列表、引用、链接，原始 HTML 按文本显示）；消息历史存 `~/.ton/agent/assistant/chat.json`，超过 80 条时较早的消息自动归档到 `chat-archive/YYYY-MM.jsonl`（保留最近 80 条在当前对话）。不在对话页时收到 Shui 新消息会在顶部「对话」标签显示红点；有待处理新事项且未打开待办时「待办」标签也显示红点，托盘图标不带任何角标点；有未读会话消息或未读待办时整枚图标按同一节奏出现/消失闪烁，tooltip 带待办/未读数量与状态。打开「待办」页即把当前待办标记已读、停止闪烁（不用逐条清掉）；之后有新待办进入待处理时才会再次闪烁，工具提示显示「新待办 N」，点击托盘优先打开「对话」；对话页可见且聚焦时自动标记已读；对话页开着时收到 Shui 新消息（后台代理提问、任务结果等）会自动刷新显示并清除未读，不用切换标签或等重新聚焦。普通问答由对话层直接回答；在对话里让 Shui 换衣服、换发型、摘戴眼镜或更新形象时，对话层会生成带 `look` 的形象请求，后台同时刷新形象照（头像/概览）和此刻的自述/照片，完成后把结果发回对话（执行中显示「形象更新中」）；需要实际动手的事（查机器/服务/日志/仓库、改代码等）由对话层交给 Ton Agent（轻量只读/短任务）或 Work Agent（完整编码工具链）在后台执行，执行结果自动回到同一对话，执行中显示对应 Agent 的处理中状态；任务在后台执行，切换页面或关闭面板不影响；后台待办处理结束后的终态结果也会发回提问所在的对话，消息下方标注关联待办与已完成/失败/未完成。
- 切换标签页保留已访问页面的 DOM、表单输入和滚动位置：再次切回时立即显示缓存并原地刷新数据（不再整页闪「加载中」）。支持 `Ctrl+PageUp` / `Ctrl+PageDown` 在 `概况 / 对话 / 工作台 / 设置` 四个主视图间循环切换（进入工作台时回到上次的二级标签，默认待办）。
- 启动 Ton Desk 或点击托盘的默认页优先级：有未读对话消息 → `对话`；否则有待办 → `待办`；否则 `概况`。普通自动任务向用户提问（`waiting_user`，非审批、非紧急 P0/P1）由 agent 用 `ton assistant chat ask <item> --text ...` 发到对话，消息带关联待办；用户在对话里回复会自动转成该事项的 `answer` 并续跑原 agent，并回一条转到 Agent 的确认；在待办/动态里回答同样会把对话里的问题标为已回复并记录这次回答（已回复的问题不再计入对话未读）；提问消息下方显示状态（待回复 / 已回复 / 已批准 / 已拒绝 / 已关闭 / 已删除），事项在气泡或待办里确认或拒绝审批、被标为已处理或删除、或在别处以终态关闭时，未回答的对话提问会自动落定，不再计入未读、也不再作为下一条消息的回答目标（已批准的提问完成后仍会收到终态结果；同一事项重新打开后的旧提问在下次对账时归档，不会影响新一次提问）；多个待回答问题按最新到最早依次回复（回答最新的之后，下一条消息会继续回答更早仍待回答的问题）；代理结束（`done` / `failed` / `blocked`、CI 验证结果、心跳超时）时结果会作为带关联待办的消息回到这段对话，保留未读红点与托盘闪烁；`kind=approval` 和紧急 P0/P1 仍保留气泡/待办审批卡。
- 待办页把 `ignored` 条目收进底部折叠的「低优先 · 已忽略 N」分组，不占主列表：triage 判为「现在不用打扰」和自动降级的来源都会进这里；卡片可「转为待办 / 已处理 / 删除」；分组标题右侧有「清空」（二次确认），一次删掉全部已忽略。分组展开状态在删除、轮询和窗口获得焦点后的重渲染中保持，不会自己折叠回去。
- 概况：左上保留当前形象大照片；右侧是完整的自述时间轴列表（最新一条也在列表内，按时间新到旧，每条带对应形象照的头像缩略图，默认每页 20 条，区域限高内部滚动，滚到底自动加载下一页）；点击任一条自述的头像缩略图可看大图，大图注明心情与时间，并优先读取该条自述的大图；大图支持左右按钮或 ←/→ 切换相邻自述，仅保留缩略图的旧记录会标注提示；每条自述下可平级留言，Shui 会接话，留言交流也会影响她此刻的心情与下一次自述；留言里交代的以后要记住并照做的事（步骤、偏好、规矩）会被记进她的备忘（`lessons.md`），之后自动处理类似事项时作为经验参考；等待接话时该条下显示「正在输入」，重开面板后也会继续自动刷新到回复出现；自述节奏由模型自己决定：生成时可给出 `next_after_minutes`（20–180 分钟）安排下一次，时段（上午/中午/下午/傍晚/晚间加班）仅作为上下文和衣着连续性依据、不单独强制刷新；mood 检查默认只更新心情/自我，只有模型明确认为值得单独记录时才写入带等待时间的 wish；非深夜另有 4–6 小时兜底，不按午夜硬切；白天同一工作时段内刷新只换环境、表情和姿态，保持同一套衣着，傍晚/晚间可自由换装。自检卡折叠为一行摘要（正常 `自检正常 · vX`，异常 `自检：N 项异常` 且默认展开）；展开后「数据源」逐行列出每个探测到的 `server（契约 / 禅道 / 知识源）`，没有发现数据源时提示「mcp.json 里没有启用的服务器」。近 7 天只渲染非零指标与有内容的明细行。待办卡片的操作全部平铺在一行，按类型收敛：通知/邮件只有「收到或已处理 / 删除」；任务用「马上做（交给工作代理）/ 完成 / 稍后 / 明天」；有链接、草稿或可打开来源的事项才有「马上做」，不是我的事仅对可回写来源显示；没有「更多」折叠。稍后与静默的条目留在待办里。
- 设置页是单列卡片（≥640px 两列、≥1320px 三列，宽卡占满一行）：特助:Shui、分模型 tokens 日上限、离机通知、Ton Desk、数据源与契约、MCP 接入。Shui 卡是一行：头像、左侧「label 在左、控件在右」的设置列（上班、汇报频率（分钟）、自动画像、分析时间 + 增量/全量两个图标）、右侧可编辑的 `identity.md`（背景/性格/语气/边界，保存即注入所有 Shui prompt）。身份区不显示标题，保存图标浮在文本框右下角；手动分析图标分别是增量/全量，说明和上次分析时间/版本/条数放在 tooltip；画像内容不在面板展示，历史版本也不提供回滚。分析在后台跑（detached + 轮询状态），不阻塞面板。「提醒偏好」不再单独设置，旧 `prefs.md` 首次迁移成画像里的 pinned 规则。数据源卡逐行列出自检发现的数据源，`契约自检` 立即重探；离机通知卡是开关、最低级别和一条命令（正文在 `TON_TEXT`，JSON 在 stdin）。助理常驻 daemon 由桌面自动托管（无开关）：它接管定时 tick、保持 MCP 连接常驻；心跳超时或崩溃时桌面调度器自动回退到自己的 CLI tick 并重启 daemon。设置项错误显示在卡片上方；桌面端日志在 `~/.ton/agent/ton-desktop.log`。

## 9. X11 细节与合成器

### 合成器与窗口轮廓（本机 xfwm4 的两个坑）

本机有合成器（xfwm4 持有 `_NET_WM_CM_S0`），实测两条结论：

1. **ARGB 透明可用，前提是窗口留在 tao 挑的 RGBA visual 上**（本机 0x4db）。此时透明区域正常露出桌面，页面轮廓的圆角和尾巴由浏览器抗锯齿，边缘平滑。早先用一个最小 GTK 窗口做探针得到过「alpha 被涂黑」的相反结论，后来用完整气泡复测（`TON_DESKTOP_COMPOSITED=1`）证明 alpha 合成本身没问题，探针的结论作废。
2. **XShape 裁形只在 root visual 上生效**：同一个裁好的窗口，放在 X 根窗口的 visual（本机 0x21）上，裁掉的区域显示桌面；放在 GDK 默认挑的 visual（本机 0x3ec，Thunar 和 Chrome 也用这个）上，裁掉的区域被涂成纯黑。用两个只有 visual 不同的探针窗口验证过。

因此有合成器时默认走透明（不裁形，由页面画轮廓）；没有合成器时才走「不透明窗口 + XShape」，后者的边缘是二值的，圆角和尾巴会有锯齿，但那是无合成器环境下唯一不露黑边的做法。

关键实现点：

- `bubble.rs::window()` 的 `transparent` 由 `Shared::composited()` 决定（启动时在主线程检测一次，`TON_DESKTOP_COMPOSITED` 可覆盖）。不要在别的线程直接调 `platform::translucent()`，GDK 必须走主线程。
- 透明窗口必须留在 RGBA visual 上：`platform::use_root_visual` 只在非透明分支执行，否则 24 位的根 visual 会把 alpha 关掉（实测透明分支被替换成 0x21 后整窗发黑）。
- 非透明分支的裁形要在 `set_size` 之后、`show()` 之前做；页面每次报告高度（`bubble_resize`）都重新裁一次。呼吸阶段同一个裁形器用小的本体参数（`Outline` 的 `span`/`depth`/`center`/`radius`）裁出小气泡，放大时在收到 `grown` 后换成整张纸面；小气泡的呼吸起伏是页面逐帧重画轮廓，窗口的裁形不跟着变，所以起伏只在 `MINI_DEPTH` 以内（56–72 px），否则会被裁掉。
- 尾巴轮廓在 `platform.rs` 和 `bubble.js` 用同一条三次曲线（两侧从底边水平切向内收、升到圆帽；Rust 按行反解曲线的半宽），任何一边改了，另一边不改就会在尾巴条上露出没裁掉的黑色。呼吸时小本体和大纸面的尾巴走的是同一段代码、同一组坐标（`tail_center`），这是「切换时尾巴不动」的来源。

`TON_DESKTOP_COMPOSITED=0|1` 可以强制覆盖检测结果：`1` 时走「ARGB 透明 + 不裁形」分支（仅当换到 alpha 真的能合成的合成器时用），`0` 时强制不透明 + 裁形。启动日志会打印 `compositor: yes/no` 和 `bubble: opaque, cut to shape`。

无合成器时同一套默认分支就能工作（本来就不依赖合成器）：不透明背景、XShape 圆角与尾巴、保留呼吸小气泡与放大动画（页面逐帧重画 SVG 轮廓，不需要合成器）。

### 焦点

- 顺序必须是：创建窗口（`visible=false`）→ 设置 GTK hint → `move_()` → `show()`；**不要**调用 `present()` 或 `set_focus()`。
- `set_type_hint(Notification)` 在多数 WM 下不会抢焦点；XFCE 下仍要配合 `accept_focus(false)`。
- 验收标准：气泡出现时在编辑器里连续输入 20 个字符，无丢失、无光标跳走。

### 全屏、锁屏与空闲（M5）

三者都在「tick 返回、准备弹气泡」时检查一次，不做后台轮询：

- 全屏：`xprop -root _NET_ACTIVE_WINDOW` 取当前窗口，再查 `_NET_WM_STATE` 是否含 `_NET_WM_STATE_FULLSCREEN`；命令缺失视为「非全屏」。
- 锁屏：`loginctl show-session $XDG_SESSION_ID -p LockedHint`，`yes` 则不弹。
- 空闲：有 `xprintidle` 时读取，超过 `desktop.idleMinutes` 视为离开。

命中任一条件：整批转待办，不弹气泡。例外是 P0——全屏或空闲时仍弹，锁屏时不弹（没人能看到）。

## 10. 托盘

- `TrayIconBuilder` + 菜单：

```text
打开
暂停 ▸
  1 小时 … 8 小时
  ─────────
  恢复
执行
─────────
设置…
退出
```

「执行」立刻强制跑一轮 tick（原来的「立即刷新」）：绕过最小提醒间隔、安静时段、暂停和每日上限，但不会绕过主备租约。开机自启不再放在托盘菜单，改到设置页「桌面」卡片里的开关。

- 状态：
  - 正常：单色图标
  - 有待处理：图标右上红点 + tooltip 带条数
  - 降级：黄点
  - 错误：红点 + tooltip 带错误摘要
- 点击托盘图标 = 打开默认页；打开前实时读一次 `status.counts.pending`，有待处理进待办，否则进概况（不依赖上一轮托盘缓存）。Linux 走 StatusNotifierItem，协议没有双击事件，单击直接打开、右键出菜单；Windows/macOS 用双击打开，单击出菜单。
- 托盘不可用时（无 ayatana）：降级为只有窗口，不阻塞启动；日志告警。

## 11. 自启与单实例

- `tauri-plugin-autostart`，启动参数 `--hidden`：开机不弹面板，只挂托盘和定时器。
- 单实例插件：第二次启动（不论参数）唤起已有实例的面板。
- 注意：设置页「Ton Desk」卡片里的「开机自启」开关会重写 `~/.config/autostart/ton-desktop.desktop`，不保留手工加的环境变量。用开发态 CLI（`TON_BIN=...`）时，关掉再打开会丢失该变量，需要手工补回。

## 12. 资源目标

| 状态 | 目标 RSS |
|---|---|
| 托盘常驻（无 webview） | < 80 MB |
| 气泡打开 | < 180 MB |
| 面板打开 | < 220 MB |

实现手段：WebView 懒创建；气泡收起后 5 分钟销毁；面板关闭后隐藏（保留页面状态），隐藏 2 小时未再打开才销毁。面板与气泡共用一个 webview 实例（切换内容）或各自独立但按需创建。面板隐藏的 ≤2 小时内会保留其内存。

## 13. 已知坑

1. **无合成器透明变黑**：见第 9 节，必须做分支。
2. **WebKitGTK DMA-BUF 渲染**：部分 Intel/Mesa 组合出现白屏或闪烁，设 `WEBKIT_DISABLE_DMABUF_RENDERER=1` 兜底。
3. **`alwaysOnTop` 抢焦点**：Tauri 的 `focus: false` 不够，GTK hint 必须补。
4. **多屏不同缩放**：位置计算按每块屏自己的 scale；不要用全局 scale。
5. **AppImage 里的托盘**：需要系统有 `libayatana-appindicator3`；deb 包可以声明依赖，AppImage 不行，打包说明里写清楚。
6. **窗口移动抖动**：X11 上连续 `move_()` 次数过多会卡；分 10–14 步足够。
7. **屏幕边缘坐标**：多屏可能是负坐标（屏在左侧），钳制逻辑要允许负数。
8. **`xprop`/`loginctl` 探测**：只在准备弹气泡时跑一次，不后台轮询；命令失败按「无全屏/未锁屏」处理。

## 14. 不等核心的开发顺序

1. 用 `ton assistant tick --mock <fixture>` 的固定 JSON 打通窗口、动画、按钮；示例在 `packages/coding-agent/test/fixtures/assistant/batch.json`，格式以 `packages/coding-agent/src/extensions/assistant/mock.ts` 头注释为准，`fresh=true` 可让每轮生成新 key 便于反复弹窗。
2. fixture 至少覆盖：1 张卡、3 张卡、长文本、P0、缺字段。
3. 按钮先只打日志；核心可用后替换为真实命令。
4. 最后接托盘状态与真实调度。

这样桌面端和核心可以在两台机器上并行推进，接口只依赖 `DESIGN.md` 第 8、9 节。
