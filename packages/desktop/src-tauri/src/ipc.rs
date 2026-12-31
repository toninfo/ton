//! Commands the bubble and panel pages call.

use crate::state::{AssistantState, Shared};
use crate::ton::{ALLOWED, SCHEDULE_ALLOWED};
use crate::{bubble, panel, scheduler};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use tauri_plugin_autostart::ManagerExt;

const ACT_TIMEOUT: Duration = Duration::from_secs(90);
/// Chat turns can delegate to a work Agent and wait several minutes; do not kill them at 90s.
const CHAT_SEND_TIMEOUT: Duration = Duration::from_secs(600);
const PORTRAIT_TIMEOUT: Duration = Duration::from_secs(240);
/// `contract` / `doctor` probe every source; 20 s cuts off slow MCP servers.
const PROBE_TIMEOUT: Duration = Duration::from_secs(60);

#[tauri::command]
pub fn bubble_state(app: AppHandle) -> Value {
    bubble::snapshot(&app.state::<Shared>())
}

/// `height` is in CSS px; `dpr` is the page's `devicePixelRatio`, the ratio between its CSS px and
/// the window's physical px (it differs from GDK's scale factor on Xft-DPI desktops).
#[tauri::command]
pub fn bubble_grown(app: AppHandle) {
    bubble::mark_grown(&app);
}

#[tauri::command]
pub fn bubble_resize(app: AppHandle, height: f64, dpr: Option<f64>) {
    bubble::resize(&app, height, dpr);
}

/// `x/y` are the pointer-down client CSS px; the shell reads the global pointer afterwards.
#[tauri::command]
pub fn bubble_drag_start(app: AppHandle, x: f64, y: f64, anchor: String) -> Result<(), String> {
    bubble::drag_start(&app, x, y, &anchor)
}

#[tauri::command]
pub fn bubble_drag_move(app: AppHandle) {
    bubble::drag_move(&app);
}

#[tauri::command]
pub fn bubble_drag_end(app: AppHandle) {
    bubble::drag_end(&app);
}

#[tauri::command]
pub async fn bubble_card_closed(app: AppHandle, id: String) {
    bubble::card_closed(&app, &id).await;
}

#[tauri::command]
pub async fn bubble_close(app: AppHandle) {
    bubble::hide(&app).await;
}

/// Esc in the panel. `panel.rs` saves the geometry, hides the window, and destroys it after 2h hidden.
#[tauri::command]
pub fn close_panel(app: AppHandle) {
    if let Some(window) = app.get_webview_window(panel::LABEL) {
        let _ = window.close();
    }
}

/// Open the panel on a tab; the bubble's "看详情" uses this to reach 汇报.
#[tauri::command]
pub fn open_panel(app: AppHandle, tab: Option<String>, focus: Option<String>) {
    crate::panel::open(&app, tab.as_deref(), focus.as_deref());
}

/// Open an http(s) or mailto link in the system browser without going through a shell.
#[tauri::command]
pub fn open_url(url: String) -> Result<(), String> {
    let target = url.trim();
    let lower = target.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")) {
        return Err("只支持打开 http/https/mailto 链接".into());
    }
    if target.len() > 4096 || target.chars().any(char::is_control) {
        return Err("链接格式无效".into());
    }
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut cmd = Command::new("rundll32");
        cmd.args(["url.dll,FileProtocolHandler", target]);
        cmd
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut cmd = Command::new("open");
        cmd.arg(target);
        cmd
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = {
        let mut cmd = Command::new("xdg-open");
        cmd.arg(target);
        cmd
    };
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = command
        .spawn()
        .map_err(|error| format!("打开链接失败：{error}"))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[tauri::command]
pub fn tick_now(app: AppHandle) {
    let shared = app.state::<Shared>();
    shared.force_tick.store(true, std::sync::atomic::Ordering::SeqCst);
    shared.wake.notify_one();
}

/// Snapshot for a newly opened panel; later changes arrive as `assistant-state` events.
#[tauri::command]
pub fn assistant_state(app: AppHandle) -> AssistantState {
    app.state::<Shared>().assistant_state()
}

/// Unread direct-chat message count for the panel's tab dot.
#[tauri::command]
pub fn chat_unread() -> Value {
    let count = crate::bubbles::chat_unread_count();
    json!({"count": count, "unread": count > 0})
}

/// Unread pending-inbox count for the panel's 待办 tab dot.
#[tauri::command]
pub fn inbox_unread(app: AppHandle) -> Value {
    let count = app
        .state::<Shared>()
        .tray_status
        .lock()
        .map(|status| status.pending_unread)
        .unwrap_or(0);
    json!({"count": count, "unread": count > 0})
}

#[tauri::command]
pub fn autostart_state(app: AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
pub fn set_autostart(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let launcher = app.autolaunch();
    let result = if enabled {
        launcher.enable()
    } else {
        launcher.disable()
    };
    result.map_err(|error| error.to_string())?;
    Ok(launcher.is_enabled().unwrap_or(enabled))
}

#[tauri::command]
pub fn daemon_state(app: AppHandle) -> Value {
    crate::daemon::status_json(&app)
}

#[tauri::command]
pub fn daemon_start(app: AppHandle) -> Value {
    crate::daemon::start(&app);
    crate::daemon::status_json(&app)
}

#[tauri::command]
pub fn daemon_stop(app: AppHandle) -> Value {
    crate::daemon::stop(&app);
    crate::daemon::status_json(&app)
}

#[tauri::command]
pub fn daemon_restart(app: AppHandle) -> Value {
    crate::daemon::stop(&app);
    crate::daemon::start(&app);
    crate::daemon::status_json(&app)
}

/// `ton kb desktop <args> --json`: native Knowledge page control plane.
#[tauri::command]
pub async fn knowledge(
    app: AppHandle,
    args: Vec<String>,
    stdin: Option<String>,
) -> Result<Value, String> {
    let mut full = Vec::with_capacity(args.len() + 1);
    full.push("desktop".to_string());
    full.extend(args);
    run_ton(
        &app,
        "kb",
        &["desktop"],
        full,
        stdin,
        Duration::from_secs(300),
    )
    .await
}

/// `ton fleet <args> --json`: shared config and responsibility leases.
#[tauri::command]
pub async fn fleet(app: AppHandle, args: Vec<String>) -> Result<Value, String> {
    run_ton(
        &app,
        "fleet",
        &["status", "doctor", "claim", "release", "sync", "push"],
        args,
        None,
        Duration::from_secs(30),
    )
    .await
}

fn mtime_ms(path: &std::path::Path) -> Option<u64> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    modified
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_millis() as u64)
}

/// Desktop/CLI versions and entry paths, so the panel can warn about stale binaries.
#[tauri::command]
pub async fn runtime_info(app: AppHandle) -> Result<Value, String> {
    let shared = app.state::<Shared>();
    let Some(ton) = shared.ton.clone() else {
        return Err("找不到 ton：设置 TON_BIN 或把 ton 放进 PATH".into());
    };
    let (command, args) = ton.command_parts();
    let entry = args.last().cloned().unwrap_or_else(|| command.clone());
    let cli_version = ton.version().await.ok();
    let desktop_mtime = std::env::current_exe()
        .ok()
        .and_then(|path| mtime_ms(&path));
    Ok(json!({
        "desktopVersion": env!("CARGO_PKG_VERSION"),
        "cliVersion": cli_version,
        "command": command,
        "args": args,
        "entryPath": entry,
        "desktopMtimeMs": desktop_mtime,
        "cliMtimeMs": mtime_ms(&PathBuf::from(&entry)),
    }))
}

/// `ton mcp serve` command parts for the settings page's copyable MCP configs.
#[tauri::command]
pub fn mcp_config(app: AppHandle) -> Result<Value, String> {
    let shared = app.state::<Shared>();
    let Some(ton) = shared.ton.clone() else {
        return Err("找不到 ton：设置 TON_BIN 或把 ton 放进 PATH".into());
    };
    let (command, mut args) = ton.command_parts();
    args.push("mcp".into());
    args.push("serve".into());
    Ok(serde_json::json!({ "command": command, "args": args }))
}

/// `ton mcp info|ping --json`: tool count/version and a live stdio handshake.
#[tauri::command]
pub async fn mcp_info(app: AppHandle, args: Vec<String>) -> Result<Value, String> {
    run_ton(
        &app,
        "mcp",
        &["info", "ping"],
        args,
        None,
        Duration::from_secs(30),
    )
    .await
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

#[derive(Clone)]
struct McpClientFile {
    id: &'static str,
    name: &'static str,
    path: PathBuf,
    kind: &'static str,
}

fn mcp_client_files() -> Vec<McpClientFile> {
    let Some(home) = home_dir() else {
        return Vec::new();
    };
    let mut files = vec![
        McpClientFile {
            id: "claude-code",
            name: "Claude Code",
            path: home.join(".claude.json"),
            kind: "json",
        },
        McpClientFile {
            id: "cursor",
            name: "Cursor",
            path: home.join(".cursor").join("mcp.json"),
            kind: "json",
        },
        McpClientFile {
            id: "codex",
            name: "Codex",
            path: home.join(".codex").join("config.toml"),
            kind: "toml",
        },
    ];
    #[cfg(windows)]
    let desktop = std::env::var_os("APPDATA").map(|path| {
        PathBuf::from(path)
            .join("Claude")
            .join("claude_desktop_config.json")
    });
    #[cfg(not(windows))]
    let desktop = Some(
        home.join(".config")
            .join("Claude")
            .join("claude_desktop_config.json"),
    );
    if let Some(path) = desktop {
        files.push(McpClientFile {
            id: "claude-desktop",
            name: "Claude Desktop",
            path,
            kind: "json",
        });
    }
    files
}

fn server_is_ton(server: &Value) -> bool {
    let command = server.get("command").and_then(Value::as_str).unwrap_or("");
    let args = server
        .get("args")
        .and_then(Value::as_array)
        .map(|values| {
            values
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(" ")
        })
        .unwrap_or_default();
    let joined = format!("{command} {args}").to_lowercase();
    let has_serve = joined.contains("mcp") && joined.contains("serve");
    has_serve && (joined.contains("ton") || joined.contains("cli.js"))
}

fn json_has_ton_servers(value: &Value) -> bool {
    if let Some(object) = value.as_object() {
        if let Some(servers) = object.get("mcpServers").and_then(Value::as_object) {
            if servers.values().any(server_is_ton) {
                return true;
            }
        }
        if object.values().any(json_has_ton_servers) {
            return true;
        }
    } else if let Some(items) = value.as_array() {
        if items.iter().any(json_has_ton_servers) {
            return true;
        }
    }
    false
}

/// Codex keeps MCP servers in TOML, where `command` and `args` are separate keys. Check each
/// `[mcp_servers.*]` block for a `ton` (or `cli.js`) command with `mcp serve` arguments; the
/// server name is arbitrary (`ton-knowledge`, for example).
fn toml_has_ton_server(text: &str) -> bool {
    let lower = text.to_lowercase();
    let is_ton = |command: &str, args: &str| {
        let command = command.to_lowercase();
        let args = args.to_lowercase();
        args.contains("mcp") && args.contains("serve") && (command.contains("ton") || command.contains("cli.js"))
    };
    let mut in_server = false;
    let mut command = String::new();
    let mut args = String::new();
    for line in lower.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            if in_server && is_ton(&command, &args) {
                return true;
            }
            in_server = line.starts_with("[mcp_servers.");
            command.clear();
            args.clear();
            continue;
        }
        if !in_server {
            continue;
        }
        if let Some(rest) = line.strip_prefix("command") {
            if let Some((_, value)) = rest.split_once('=') {
                command = value.trim().trim_matches(|c| c == '"' || c == '\'').to_string();
            }
        } else if line.starts_with("args") {
            args = line.to_string();
        }
    }
    in_server && is_ton(&command, &args)
}

fn mcp_client_status(file: &McpClientFile) -> Value {
    if !file.path.is_file() {
        return json!({
            "id": file.id,
            "name": file.name,
            "path": file.path.display().to_string(),
            "present": false,
            "configured": false,
        });
    }
    let text = std::fs::read_to_string(&file.path).unwrap_or_default();
    if file.kind == "toml" {
        let configured = toml_has_ton_server(&text);
        return json!({
            "id": file.id,
            "name": file.name,
            "path": file.path.display().to_string(),
            "present": true,
            "configured": configured,
        });
    }
    match serde_json::from_str::<Value>(&text) {
        Ok(value) => {
            let configured = json_has_ton_servers(&value);
            json!({
                "id": file.id,
                "name": file.name,
                "path": file.path.display().to_string(),
                "present": true,
                "configured": configured,
            })
        }
        Err(error) => json!({
            "id": file.id,
            "name": file.name,
            "path": file.path.display().to_string(),
            "present": true,
            "configured": false,
            "error": error.to_string(),
        }),
    }
}

#[tauri::command]
pub fn mcp_clients() -> Value {
    json!({ "clients": mcp_client_files().iter().map(mcp_client_status).collect::<Vec<_>>() })
}

/// `ton collector status|pause|resume --json`.
#[tauri::command]
pub async fn collector(app: AppHandle, args: Vec<String>) -> Result<Value, String> {
    run_ton(
        &app,
        "collector",
        &["status", "pause", "resume", "interval", "proxy"],
        args,
        None,
        Duration::from_secs(20),
    )
    .await
}

/// `ton memory status --json`.
#[tauri::command]
pub async fn memory_status(app: AppHandle) -> Result<Value, String> {
    run_ton(
        &app,
        "memory",
        &["status"],
        vec!["status".into()],
        None,
        Duration::from_secs(20),
    )
    .await
}

/// `ton mirror <args> --json`: status, config, manual sync and per-slot pull.
#[tauri::command]
pub async fn mirror(app: AppHandle, args: Vec<String>) -> Result<Value, String> {
    run_ton(
        &app,
        "mirror",
        &["status", "sync", "config", "pull"],
        args,
        None,
        Duration::from_secs(600),
    )
    .await
}

/// Insert a real inbox item so the user can verify the bubble/notification path.
#[tauri::command]
pub async fn notify_test(app: AppHandle) -> Result<Value, String> {
    let shared = app.state::<Shared>();
    let Some(ton) = shared.ton.clone() else {
        return Err("找不到 ton：设置 TON_BIN 或把 ton 放进 PATH".into());
    };
    let key = format!(
        "desktop-test-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_secs())
            .unwrap_or(0)
    );
    let args = vec![
        "notify".to_string(),
        "--title".to_string(),
        "ton 测试提醒".to_string(),
        "--body".to_string(),
        "看到这条说明气泡与收件箱链路正常。".to_string(),
        "--urgency".to_string(),
        "P2".to_string(),
        "--key".to_string(),
        key,
        "--source".to_string(),
        "desktop-test".to_string(),
        "--json".to_string(),
    ];
    let output = ton
        .assistant(&args, Duration::from_secs(20))
        .await
        .map_err(|error| error.to_string())?;
    match output.json {
        Some(json) => match json.get("error").and_then(Value::as_str) {
            Some(error) => Err(error.to_string()),
            None => {
                if let Some(id) = json.get("id").and_then(Value::as_str) {
                    let item = json!({
                        "id": id,
                        "title": "ton 测试提醒",
                        "why": "看到这条说明气泡与收件箱链路正常。",
                        "urgency": "P2",
                        "source_label": "测试",
                        "context": "通知",
                    });
                    crate::bubble::present(&app, vec![item]).await;
                }
                Ok(json)
            }
        },
        None => Err(if output.stderr.is_empty() {
            format!("ton 退出码 {}", output.code)
        } else {
            output.stderr
        }),
    }
}

/// `ton mirror status --json`: role, lease and last sync for the collector page.
#[tauri::command]
pub async fn mirror_status(app: AppHandle) -> Result<Value, String> {
    run_ton(
        &app,
        "mirror",
        &["status"],
        vec!["status".into()],
        None,
        Duration::from_secs(10),
    )
    .await
}

#[tauri::command]
pub async fn daemon_logs(app: AppHandle, lines: Option<u32>) -> Result<Value, String> {
    let count = lines.unwrap_or(200).to_string();
    run_ton(
        &app,
        "collector",
        &["logs", "status"],
        vec!["logs".into(), "--lines".into(), count],
        None,
        Duration::from_secs(20),
    )
    .await
}

/// Run `ton <group> <args> --json` with the panel's allowlist and turn both the exit status and
/// a JSON `error` field into an IPC error.
async fn run_ton(
    app: &AppHandle,
    group: &str,
    allowed: &[&str],
    args: Vec<String>,
    stdin: Option<String>,
    limit: Duration,
) -> Result<Value, String> {
    let command = args.first().map(String::as_str).unwrap_or_default();
    if !allowed.contains(&command) {
        return Err(if group == "schedule" {
            format!("不支持的定时任务命令：{command}")
        } else {
            format!("不支持的命令：{command}")
        });
    }
    let shared = app.state::<Shared>();
    let Some(ton) = shared.ton.clone() else {
        return Err("找不到 ton：设置 TON_BIN 或把 ton 放进 PATH".into());
    };
    let mut full = args;
    full.push("--json".into());
    let output = ton
        .run_in(group, &full, limit, stdin.as_deref())
        .await
        .map_err(|error| error.to_string())?;
    match output.json {
        Some(json) => match json.get("error").and_then(Value::as_str) {
            Some(error) => Err(error.to_string()),
            None => Ok(json),
        },
        None => Err(if output.stderr.is_empty() {
            format!("ton 退出码 {}", output.code)
        } else {
            output.stderr
        }),
    }
}

#[tauri::command]
pub fn schedule_unseen(app: AppHandle) -> Value {
    crate::schedule::unseen_json(&app)
}

#[tauri::command]
pub fn schedule_unseen_clear(app: AppHandle, job_id: Option<String>, run_id: Option<u64>) -> Value {
    crate::schedule::clear_unseen(&app, job_id.as_deref(), run_id)
}

/// `ton schedule <args> --json`. Only `SCHEDULE_ALLOWED` subcommands; `execute` stays internal.
#[tauri::command]
pub async fn schedule(
    app: AppHandle,
    args: Vec<String>,
    stdin: Option<String>,
) -> Result<Value, String> {
    let command = args.first().cloned().unwrap_or_default();
    if command == "execute" || args.iter().any(|arg| arg == "--wait") {
        return Err("不支持的定时任务参数".into());
    }
    let mut args = args;
    if command == "run" && !args.iter().any(|arg| arg == "--detach") {
        args.push("--detach".into());
    }
    let json = run_ton(
        &app,
        "schedule",
        SCHEDULE_ALLOWED,
        args,
        stdin,
        scheduler::SHORT_TIMEOUT,
    )
    .await?;
    if matches!(
        command.as_str(),
        "add" | "update" | "remove" | "enable" | "disable" | "run" | "prune"
    ) {
        app.state::<Shared>().schedule_wake.notify_one();
    }
    Ok(json)
}

/// `ton assistant <args> --json`. Only `ALLOWED` subcommands; acks and deletes are attributed to the desktop.
/// Save a user-selected portrait as the new identity base. The CLI decodes the data URL on the
/// next refresh; auto-generated portraits only replace `portrait.png`, never this base.
#[tauri::command]
pub fn portrait_set_base(data_url: String) -> Result<(), String> {
    let Some(home) = home_dir() else {
        return Err("找不到用户目录".into());
    };
    let dir = home.join(".ton/agent/assistant");
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    std::fs::write(dir.join("portrait-base.png.b64"), data_url).map_err(|error| error.to_string())
}

/// Restore the packaged default portrait as the identity base.
#[tauri::command]
pub fn portrait_reset_base() -> Result<(), String> {
    let Some(home) = home_dir() else {
        return Err("找不到用户目录".into());
    };
    let dir = home.join(".ton/agent/assistant");
    let _ = std::fs::remove_file(dir.join("portrait-base.png"));
    let _ = std::fs::remove_file(dir.join("portrait-base.png.b64"));
    Ok(())
}

#[tauri::command]
pub async fn ton(app: AppHandle, args: Vec<String>, stdin: Option<String>) -> Result<Value, String> {
    let command = args.first().cloned().unwrap_or_default();
    // Profile analysis is minutes long; the panel starts it and polls `profile status`.
    if command == "profile"
        && args.get(1).map(String::as_str) == Some("analyze")
        && !args.iter().any(|arg| arg == "--detach")
    {
        return Err("profile analyze must use --detach from the desktop".into());
    }
    let limit = match command.as_str() {
        "chat" if args.get(1).map(String::as_str) == Some("send") => CHAT_SEND_TIMEOUT,
        "act" | "chat" => ACT_TIMEOUT,
        "portrait" => PORTRAIT_TIMEOUT,
        "contract" | "doctor" => PROBE_TIMEOUT,
        _ => scheduler::SHORT_TIMEOUT,
    };
    let mut args = args;
    if matches!(command.as_str(), "ack" | "delete") {
        args.extend(["--actor".to_string(), "desktop".to_string()]);
    }
    let json = run_ton(&app, "assistant", ALLOWED, args, stdin, limit).await?;
    if command == "inbox" {
        if let Some(counts) = json.get("counts") {
            let pending = counts.get("pending").and_then(Value::as_u64);
            let pending_unread = counts.get("pending_unread").and_then(Value::as_u64);
            if pending.is_some() || pending_unread.is_some() {
                crate::tray::update(&app, |tray| {
                    if let Some(pending) = pending {
                        tray.pending = pending;
                    }
                    if let Some(pending_unread) = pending_unread {
                        tray.pending_unread = pending_unread;
                    }
                });
            }
        }
    }
    if command == "chat" {
        let count = crate::bubbles::chat_unread_count();
        crate::tray::update(&app, |tray| tray.unread = count);
    }
    if matches!(
        command.as_str(),
        "ack"
            | "act"
            | "delete"
            | "dismiss"
            | "skip"
            | "answer"
            | "approve"
            | "reject"
            | "retry"
            | "pause"
            | "resume"
            | "inbox"
    ) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { scheduler::refresh_status(&app).await });
    }
    Ok(json)
}

#[cfg(test)]
mod mcp_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn detects_ton_server_by_command_not_name() {
        let config = json!({
            "mcpServers": {
                "ton-knowledge": { "command": "ton", "args": ["mcp", "serve"] }
            }
        });
        assert!(json_has_ton_servers(&config));
    }

    #[test]
    fn ignores_unrelated_servers() {
        let config = json!({
            "mcpServers": {
                "other": { "command": "npx", "args": ["some-mcp"] }
            }
        });
        assert!(!json_has_ton_servers(&config));
    }

    #[test]
    fn detects_ton_mcp_in_a_codex_toml_section() {
        let text = r#"
[mcp_servers.context7]
command = "npx"
args = ["-y", "@upstash/context7-mcp"]

[mcp_servers.ton-knowledge]
command = "/home/user/.local/bin/ton"
args = ["mcp", "serve"]

[projects."/home/user/Documents"]
trust_level = "trusted"
"#;
        assert!(toml_has_ton_server(text));
    }

    #[test]
    fn ignores_codex_toml_without_a_ton_server() {
        let text = r#"
[mcp_servers.zentao]
url = "http://zentao.example/mcp"

[mcp_servers.other]
command = "npx"
args = ["-y", "other-mcp", "serve"]
"#;
        assert!(!toml_has_ton_server(text));
    }

    #[test]
    fn detects_a_windows_ton_exe_command() {
        let text = r#"
[mcp_servers.ton]
command = "D:\\Working\\ton-runtime\\ton.cmd"
args = ["mcp", "serve"]
"#;
        assert!(toml_has_ton_server(text));
    }
}
