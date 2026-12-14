//! Assistant daemon supervisor: runs `ton assistant daemon run` when the user enables it from
//! the settings page, restarts it with backoff, and exposes start/stop/status/logs to the panel.
//! The CLI owns the tick loop and `daemon.json`; this module owns the child lifecycle and the
//! persisted "managed by desktop" preference.

use crate::state::{log, AssistantDaemonState, Shared};
use crate::ton::Ton;
use serde_json::{json, Value};
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncBufReadExt, BufReader};

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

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

fn status_path() -> Option<PathBuf> {
    assistant_dir().map(|dir| dir.join("daemon.json"))
}

fn pref_path() -> Option<PathBuf> {
    assistant_dir().map(|dir| dir.join("daemon-managed.json"))
}

fn log_path() -> Option<PathBuf> {
    assistant_dir().map(|dir| dir.join("daemon.log"))
}

fn read_enabled() -> bool {
    let Some(path) = pref_path() else {
        return false;
    };
    let Ok(text) = std::fs::read_to_string(path) else {
        return false;
    };
    serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|value| value["enabled"].as_bool())
        .unwrap_or(false)
}

fn write_enabled(enabled: bool) {
    let Some(path) = pref_path() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let body = json!({ "enabled": enabled }).to_string();
    if let Err(error) = std::fs::write(&path, body) {
        log(format!("assistant daemon pref: {error}"));
    }
}

fn cli_status() -> Option<Value> {
    let text = std::fs::read_to_string(status_path()?).ok()?;
    serde_json::from_str::<Value>(&text).ok()
}

/// True while the CLI heartbeat is fresh. The scheduler uses the same rule to decide whether the
/// daemon owns the tick cadence.
fn cli_alive() -> bool {
    let Some(status) = cli_status() else {
        return false;
    };
    if status["running"] != true {
        return false;
    }
    let Some(updated) = status["updatedAtMs"].as_i64() else {
        return false;
    };
    // Heartbeats run every 30s even while idle; two minutes covers a slow round.
    now_ms().saturating_sub(updated.max(0) as u64) <= 2 * 60_000
}

/// The child was killed without a chance to write its own status; leave `running=false` so the
/// scheduler and the panel do not wait out the heartbeat window.
fn mark_cli_stopped() {
    let Some(path) = status_path() else {
        return;
    };
    let Ok(text) = std::fs::read_to_string(&path) else {
        return;
    };
    let Ok(mut value) = serde_json::from_str::<Value>(&text) else {
        return;
    };
    value["running"] = json!(false);
    value["note"] = json!("stopped");
    let _ = std::fs::write(&path, value.to_string());
}

fn update(app: &AppHandle, change: impl FnOnce(&mut AssistantDaemonState)) {
    if let Ok(mut state) = app.state::<Shared>().assistant_daemon.lock() {
        change(&mut state);
    }
}

pub fn status_json(app: &AppHandle) -> Value {
    let shared = app.state::<Shared>();
    let state = match shared.assistant_daemon.lock() {
        Ok(state) => state.clone(),
        Err(_) => AssistantDaemonState::default(),
    };
    let cli = cli_status();
    let alive = cli_alive();
    let pid = state.pid.or_else(|| {
        cli.as_ref()
            .and_then(|value| value["pid"].as_u64())
            .map(|pid| pid as u32)
    });
    json!({
        "enabled": shared.assistant_daemon_enabled.load(Ordering::Relaxed),
        "running": state.running || alive,
        "managed": state.running,
        "pid": pid,
        "startedAtMs": state.started_at_ms,
        "lastError": state.last_error,
        "lastExit": state.last_exit,
        "cli": cli,
    })
}

pub fn start(app: &AppHandle) {
    let shared = app.state::<Shared>();
    write_enabled(true);
    shared.assistant_daemon_enabled.store(true, Ordering::Relaxed);
    shared.assistant_daemon_wake.notify_one();
    log("assistant daemon: start requested");
}

pub fn stop(app: &AppHandle) {
    let shared = app.state::<Shared>();
    write_enabled(false);
    shared.assistant_daemon_enabled.store(false, Ordering::Relaxed);
    if let Ok(mut state) = shared.assistant_daemon.lock() {
        state.running = false;
        state.pid = None;
    }
    if let Some(ton) = shared.ton.clone() {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            // Ask politely first: SIGTERM lets the daemon write its own stopped status and close
            // the DB. An externally started daemon is not our child, so this is the only path.
            let args = vec!["daemon".to_string(), "stop".to_string(), "--json".to_string()];
            let _ = ton.assistant(&args, Duration::from_secs(10)).await;
            tokio::time::sleep(Duration::from_millis(2500)).await;
            if let Ok(mut guard) = app.state::<Shared>().assistant_daemon_child.lock() {
                if let Some(child) = guard.as_mut() {
                    let _ = child.start_kill();
                }
                *guard = None;
            }
            mark_cli_stopped();
            log("assistant daemon: stopped");
        });
    } else {
        mark_cli_stopped();
    }
    log("assistant daemon: disabled");
}

pub fn logs(lines: usize) -> Vec<String> {
    let Some(path) = log_path() else {
        return Vec::new();
    };
    let Ok(mut file) = std::fs::File::open(path) else {
        return Vec::new();
    };
    let _ = file.seek(SeekFrom::End(-(64 * 1024)));
    let mut text = String::new();
    let _ = file.read_to_string(&mut text);
    let mut out: Vec<String> = text.lines().rev().take(lines).map(str::to_string).collect();
    out.reverse();
    out
}

pub async fn run(app: AppHandle) {
    let shared_enabled = read_enabled();
    app.state::<Shared>()
        .assistant_daemon_enabled
        .store(shared_enabled, Ordering::Relaxed);
    let mut backoff = 1_000u64;
    loop {
        let enabled = app
            .state::<Shared>()
            .assistant_daemon_enabled
            .load(Ordering::Relaxed);
        if !enabled {
            tokio::time::sleep(Duration::from_secs(1)).await;
            continue;
        }
        let (has_child, alive) = {
            let shared = app.state::<Shared>();
            let has_child = shared
                .assistant_daemon_child
                .lock()
                .map(|guard| guard.is_some())
                .unwrap_or(false);
            (has_child, cli_alive())
        };
        if !has_child && alive {
            // Already running from the CLI or a previous desktop process: attach for display only.
            let cli = cli_status();
            update(&app, |state| {
                state.running = false;
                state.pid = cli
                    .as_ref()
                    .and_then(|value| value["pid"].as_u64())
                    .map(|pid| pid as u32);
            });
            tokio::time::sleep(Duration::from_secs(2)).await;
            continue;
        }
        if !has_child {
            let Some(ton) = app.state::<Shared>().ton.clone() else {
                update(&app, |state| state.last_error = Some("找不到 ton 可执行文件".into()));
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            };
            if let Err(error) = spawn(&app, &ton) {
                update(&app, |state| {
                    state.running = false;
                    state.pid = None;
                    state.last_error = Some(error.clone());
                });
                log(format!("assistant daemon spawn failed: {error}"));
                tokio::time::sleep(Duration::from_millis(backoff)).await;
                backoff = (backoff * 2).min(30_000);
                continue;
            }
            backoff = 1_000;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        let exited = {
            let shared = app.state::<Shared>();
            let mut guard = match shared.assistant_daemon_child.lock() {
                Ok(guard) => guard,
                Err(_) => continue,
            };
            match guard.as_mut() {
                Some(child) => match child.try_wait() {
                    Ok(Some(status)) => {
                        *guard = None;
                        Some(Ok(status.code()))
                    }
                    Ok(None) => None,
                    Err(error) => {
                        *guard = None;
                        Some(Err(error.to_string()))
                    }
                },
                None => Some(Ok(None)),
            }
        };
        if let Some(result) = exited {
            match result {
                Ok(code) => {
                    update(&app, |state| {
                        state.running = false;
                        state.pid = None;
                        state.last_exit = code;
                        if code != Some(0) {
                            state.last_error = Some(format!("daemon exited with {code:?}"));
                        }
                    });
                    log(format!("assistant daemon exited code={code:?}"));
                }
                Err(error) => {
                    update(&app, |state| {
                        state.running = false;
                        state.pid = None;
                        state.last_error = Some(error.clone());
                    });
                    log(format!("assistant daemon wait error: {error}"));
                }
            }
            tokio::time::sleep(Duration::from_millis(backoff)).await;
            backoff = (backoff * 2).min(30_000);
        }
    }
}

fn spawn(app: &AppHandle, ton: &Ton) -> Result<(), String> {
    let mut command = ton.assistant_daemon_command();
    command
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .map_err(|error| format!("启动助理 daemon 失败：{error}"))?;
    let pid = child.id();
    if let Some(stdout) = child.stdout.take() {
        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                log(format!("assistant daemon: {line}"));
            }
        });
    }
    if let Some(stderr) = child.stderr.take() {
        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                log(format!("assistant daemon: {line}"));
            }
        });
    }
    if let Ok(mut guard) = app.state::<Shared>().assistant_daemon_child.lock() {
        *guard = Some(child);
    }
    update(app, |state| {
        state.running = true;
        state.pid = pid;
        state.started_at_ms = now_ms();
        state.last_error = None;
    });
    log(format!("assistant daemon spawned pid={pid:?}"));
    Ok(())
}
