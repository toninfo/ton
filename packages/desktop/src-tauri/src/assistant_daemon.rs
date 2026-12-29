//! Assistant daemon supervisor: keeps one `ton assistant daemon run` alive while the desktop is
//! running. The daemon owns the tick cadence (the scheduler presents its `last-tick.json` batches
//! and falls back to its own CLI tick only when the heartbeat is stale). There is no user-facing
//! switch: a persistent process is strictly better than spawning a fresh CLI tick every round, and
//! a crashed daemon is restarted with backoff.

use crate::state::{log, Shared};
use crate::ton::Ton;
use serde_json::Value;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncBufReadExt, BufReader};

const MAX_RESTART_FAILURES: u32 = 5;
const STABLE_RUN: Duration = Duration::from_secs(60);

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

fn cli_status() -> Option<Value> {
    let text = std::fs::read_to_string(assistant_dir()?.join("daemon.json")).ok()?;
    serde_json::from_str::<Value>(&text).ok()
}

/// True while the daemon heartbeat is fresh; an externally started daemon is left alone so the
/// desktop does not spawn a second one that would just fail the CLI daemon lock.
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

pub async fn run(app: AppHandle) {
    let mut backoff = 1_000u64;
    let mut failures = 0u32;
    let mut spawned_at: Option<Instant> = None;
    loop {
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
            // Already running from the CLI or a previous desktop process.
            tokio::time::sleep(Duration::from_secs(2)).await;
            continue;
        }
        if !has_child {
            let Some(ton) = app.state::<Shared>().ton.clone() else {
                tokio::time::sleep(Duration::from_secs(5)).await;
                continue;
            };
            if let Err(error) = spawn(&app, &ton) {
                log(format!("assistant daemon spawn failed: {error}"));
                failures += 1;
                if failures >= MAX_RESTART_FAILURES {
                    log(format!(
                        "assistant daemon supervisor stopped after {failures} consecutive failures"
                    ));
                    return;
                }
                tokio::time::sleep(Duration::from_millis(backoff)).await;
                backoff = (backoff * 2).min(30_000);
                continue;
            }
            spawned_at = Some(Instant::now());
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
                Ok(code) => log(format!("assistant daemon exited code={code:?}")),
                Err(error) => log(format!("assistant daemon wait error: {error}")),
            }
            if let Some(started) = spawned_at.take() {
                if started.elapsed() >= STABLE_RUN {
                    failures = 0;
                    backoff = 1_000;
                }
            }
            failures += 1;
            if failures >= MAX_RESTART_FAILURES {
                log(format!(
                    "assistant daemon supervisor stopped after {failures} consecutive failures"
                ));
                return;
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
    log(format!("assistant daemon spawned pid={pid:?}"));
    Ok(())
}
