//! Every `tickMinutes` (+0–5 min jitter): `ton assistant tick --json`, then show the batch. A failing
//! round only colours the tray; the loop never exits.

use crate::state::{log, AssistantState, DesktopConfig, Mode, Shared};
use crate::tray::{self, Health};
use crate::{away, bubble};
use rand::Rng;
use serde_json::Value;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

const STARTUP_DELAY: Duration = Duration::from_secs(15);
const TICK_TIMEOUT: Duration = Duration::from_secs(360);
pub const SHORT_TIMEOUT: Duration = Duration::from_secs(20);
const JITTER_SECONDS: u64 = 5 * 60;

/// Last daemon tick the desktop already presented, so a restart does not replay the same batch.
static LAST_DAEMON_TICK_MS: AtomicI64 = AtomicI64::new(0);
/// The first read after launch seeds the cursor instead of replaying the last batch.
static DAEMON_CURSOR_READY: AtomicBool = AtomicBool::new(false);

fn assistant_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(|home| {
            PathBuf::from(home)
                .join(".ton")
                .join("agent")
                .join("assistant")
        })
}

/// True while the assistant daemon's heartbeat is fresh; the desktop then skips its own CLI tick.
fn daemon_alive() -> bool {
    let Some(dir) = assistant_dir() else {
        return false;
    };
    let Ok(text) = fs::read_to_string(dir.join("daemon.json")) else {
        return false;
    };
    let Ok(json) = serde_json::from_str::<Value>(&text) else {
        return false;
    };
    if json["running"] != true {
        return false;
    }
    let Some(updated) = json["updatedAtMs"].as_i64() else {
        return false;
    };
    // The daemon writes a heartbeat every 30s, so two minutes is enough to call it alive. Tick
    // presentation below uses a longer window because desktop rounds are minutes apart.
    now_ms().saturating_sub(updated as u64) <= 2 * 60_000
}

/// A daemon tick the desktop has not presented yet. Old ticks are ignored instead of replayed.
fn daemon_tick() -> Option<(i32, Value)> {
    let dir = assistant_dir()?;
    let text = fs::read_to_string(dir.join("last-tick.json")).ok()?;
    let json = serde_json::from_str::<Value>(&text).ok()?;
    let finished = json["finished_at_ms"].as_i64()?;
    if !DAEMON_CURSOR_READY.swap(true, Ordering::SeqCst) {
        // A desktop restart must not pop the batch it already showed before exiting.
        LAST_DAEMON_TICK_MS.store(finished, Ordering::SeqCst);
        return None;
    }
    let last = LAST_DAEMON_TICK_MS.load(Ordering::SeqCst);
    if finished <= last {
        return None;
    }
    LAST_DAEMON_TICK_MS.store(finished, Ordering::SeqCst);
    // A tick older than the daemon's heartbeat window is history, not news.
    let minutes = read_daemon_tick_minutes().unwrap_or(15).max(1);
    let window = (minutes * 2).max(5) * 60_000 + 5 * 60_000;
    if now_ms().saturating_sub(finished.max(0) as u64) > window {
        return None;
    }
    let code = json["exit_code"].as_i64().unwrap_or(0) as i32;
    Some((code, json))
}

fn read_daemon_tick_minutes() -> Option<u64> {
    let dir = assistant_dir()?;
    let text = fs::read_to_string(dir.join("daemon.json")).ok()?;
    let json = serde_json::from_str::<Value>(&text).ok()?;
    json["tickMinutes"].as_u64()
}

pub async fn run(app: AppHandle) {
    let first = if app.state::<Shared>().mode == Mode::Live {
        STARTUP_DELAY
    } else {
        Duration::from_secs(1)
    };
    tokio::time::sleep(first).await;
    loop {
        round(&app).await;
        let shared = app.state::<Shared>();
        let minutes = shared.config().tick_minutes;
        let jitter = rand::thread_rng().gen_range(0..JITTER_SECONDS);
        let wait = Duration::from_secs(minutes * 60 + jitter);
        tokio::select! {
            _ = tokio::time::sleep(wait) => {}
            _ = shared.wake.notified() => {}
        }
    }
}

/// Re-read the desktop settings and counts (no model call).
pub async fn refresh_status(app: &AppHandle) {
    let shared = app.state::<Shared>();
    let Some(ton) = shared.ton.clone() else {
        return;
    };
    match ton
        .assistant(&["status".into(), "--json".into()], SHORT_TIMEOUT)
        .await
    {
        Ok(output) => {
            let Some(status) = output.json.filter(|json| json.get("error").is_none()) else {
                log(format!("status failed: {}", output.stderr));
                return;
            };
            if let Ok(mut config) = shared.config.lock() {
                *config = DesktopConfig::from_status(&status);
            }
            let pending = status["counts"]["pending"].as_u64().unwrap_or(0);
            let pending_unread = status["counts"]["pending_unread"].as_u64().unwrap_or(0);
            let paused = status["paused_until"].as_str().map(str::to_string);
            tray::update(app, |tray| {
                tray.pending = pending;
                tray.pending_unread = pending_unread;
                tray.paused_until = paused;
            });
        }
        Err(error) => log(format!("status: {error}")),
    }
}

/// What one tick produced, kept for the panel's "上次运行" line even when the round bailed out.
#[derive(Default)]
struct RoundOutcome {
    code: Option<i32>,
    decision: Option<String>,
    reason: Option<String>,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

fn update_assistant(app: &AppHandle, change: impl FnOnce(&mut AssistantState)) {
    let shared = app.state::<Shared>();
    shared.set_assistant(change);
    let state = shared.assistant_state();
    if let Err(error) = app.emit("assistant-state", &state) {
        log(format!("assistant-state: {error}"));
    }
}

async fn round(app: &AppHandle) {
    let force = app
        .state::<Shared>()
        .force_tick
        .swap(false, Ordering::SeqCst);
    update_assistant(app, |state| {
        state.running = true;
        state.started_at_ms = now_ms();
    });
    let outcome = tick_round(app, force).await;
    let finished = now_ms();
    update_assistant(app, |state| {
        state.running = false;
        state.last_finished_at_ms = finished;
        state.last_exit_code = outcome.code;
        state.last_decision = outcome.decision;
        state.last_reason = outcome.reason;
    });
}

async fn tick_round(app: &AppHandle, force: bool) -> RoundOutcome {
    // A running daemon owns the cadence. Present its newest finished batch (the daemon cannot pop
    // windows by itself) and only fall back to the CLI tick when its heartbeat is stale.
    if !force && daemon_alive() {
        if let Some((code, json)) = daemon_tick() {
            let outcome = apply_tick(app, code, &json).await;
            // A daemon tick can be minutes old by the time the desktop presents it; refresh the
            // live counts so a stale pending count never keeps the tray blinking after the user
            // has already cleared the items.
            refresh_status(app).await;
            return outcome;
        }
        refresh_status(app).await;
        return RoundOutcome::default();
    }
    let shared = app.state::<Shared>();
    let mut args: Vec<String> = vec![
        "tick".into(),
        "--json".into(),
        "--trigger".into(),
        "desktop".into(),
    ];
    if force {
        args.push("--force".into());
    }
    if let Mode::Mock(path) = &shared.mode {
        args.extend(["--mock".to_string(), path.clone()]);
    }
    let Some(ton) = shared.ton.clone() else {
        tray::update(app, |tray| {
            tray.health = Health::Error;
            tray.message = "找不到 ton：设置 TON_BIN 或把 ton 放进 PATH".into();
        });
        return RoundOutcome {
            reason: Some("找不到 ton：设置 TON_BIN 或把 ton 放进 PATH".into()),
            ..RoundOutcome::default()
        };
    };
    refresh_status(app).await;
    let output = match ton.assistant(&args, TICK_TIMEOUT).await {
        Ok(output) => output,
        Err(error) => {
            log(format!("tick: {error}"));
            tray::update(app, |tray| {
                tray.health = Health::Error;
                tray.message = error.to_string();
            });
            return RoundOutcome {
                reason: Some(error.to_string()),
                ..RoundOutcome::default()
            };
        }
    };
    let Some(json) = output
        .json
        .filter(|json| json.get("error").is_none() && json.get("schema").is_some())
    else {
        let message =
            first_line(&output.stderr).unwrap_or_else(|| format!("tick 退出码 {}", output.code));
        log(format!("tick failed: {message}"));
        tray::update(app, |tray| {
            tray.health = Health::Error;
            tray.message = message.clone();
        });
        return RoundOutcome {
            code: Some(output.code),
            reason: Some(message),
            ..RoundOutcome::default()
        };
    };
    let outcome = apply_tick(app, output.code, &json).await;
    refresh_status(app).await;
    outcome
}

async fn apply_tick(app: &AppHandle, code: i32, json: &Value) -> RoundOutcome {
    let shared = app.state::<Shared>();
    let pending = json["pending"].as_u64().unwrap_or(0);
    let degraded: Vec<String> = json["degraded"]
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|value| value.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    tray::update(app, |tray| {
        tray.pending = pending;
        match code {
            0 | 3 => {
                tray.health = Health::Ok;
                tray.message.clear();
            }
            2 => {
                tray.health = Health::Degraded;
                tray.message = format!("部分数据源失败：{}", degraded.join("、"));
            }
            code => {
                tray.health = Health::Error;
                tray.message = format!("tick 退出码 {code}");
            }
        }
    });
    let outcome = RoundOutcome {
        code: Some(code),
        decision: json["decision"].as_str().map(str::to_string),
        reason: json["reason"].as_str().map(str::to_string),
    };
    if !matches!(code, 0 | 2) {
        return outcome;
    }
    let items = batch_items(json);
    if items.is_empty() {
        return outcome;
    }
    let config = shared.config();
    let suppression_config = config.clone();
    let suppression = tokio::task::spawn_blocking(move || {
        crate::platform::suppression(
            suppression_config.suppress_fullscreen,
            suppression_config.suppress_locked,
            suppression_config.idle_minutes,
        )
    })
    .await
    .unwrap_or_default();
    // Has P0 → show anyway, except on a locked screen where nobody can see it.
    let urgent = items.iter().any(|item| item["urgency"] == "P0");
    // Locked or idle means the user is away; tell Shui so she posts the batch to the direct chat,
    // which the mobile PWA pushes to the phone. A P0 bubble still shows when the screen is visible.
    if suppression.locked || suppression.idle {
        let _ = away::notify_assistant(app, &items).await;
    }
    if let Some(reason) = suppression.reason() {
        if !urgent || suppression.locked {
            log(format!(
                "bubble held back ({reason}); {} item(s) stay in the inbox",
                items.len()
            ));
            return outcome;
        }
    }
    bubble::present(app, items).await;
    outcome
}

fn batch_items(tick: &Value) -> Vec<Value> {
    tick["batch"]["items"]
        .as_array()
        .cloned()
        .unwrap_or_default()
}

fn first_line(text: &str) -> Option<String> {
    text.lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| line.chars().take(120).collect())
}

/// `pause --for <duration>`, or `resume` when `duration` is None.
pub async fn pause(app: &AppHandle, duration: Option<&str>) {
    let shared = app.state::<Shared>();
    let Some(ton) = shared.ton.clone() else {
        return;
    };
    let args: Vec<String> = match duration {
        Some(duration) => vec![
            "pause".into(),
            "--for".into(),
            duration.into(),
            "--json".into(),
        ],
        None => vec!["resume".into(), "--json".into()],
    };
    if let Err(error) = ton.assistant(&args, SHORT_TIMEOUT).await {
        log(format!("pause: {error}"));
    }
    refresh_status(app).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_batch_items_and_tolerates_missing_fields() {
        assert_eq!(
            batch_items(&json!({"batch": {"items": [{"id": "a"}]}})).len(),
            1
        );
        assert!(batch_items(&json!({"batch": null})).is_empty());
        assert_eq!(
            first_line("\n  Error: boom\nmore"),
            Some("Error: boom".into())
        );
    }
}
