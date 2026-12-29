//! Collector daemon supervisor: runs `ton collector run`, restarts with backoff, and exposes
//! start/stop/status to the panel. The CLI owns the loop and status file; this module only owns
//! the child process lifecycle.

use crate::state::{log, DaemonState, Shared};
use crate::ton::Ton;
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncBufReadExt, BufReader};

const MAX_CONSECUTIVE_FAILURES: u32 = 5;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn update(app: &AppHandle, change: impl FnOnce(&mut DaemonState)) {
    if let Ok(mut state) = app.state::<Shared>().daemon.lock() {
        change(&mut state);
    }
}

pub fn status_json(app: &AppHandle) -> Value {
    let shared = app.state::<Shared>();
    let state = match shared.daemon.lock() {
        Ok(state) => state.clone(),
        Err(_) => DaemonState::default(),
    };
    json!({
        "enabled": shared.daemon_enabled.load(Ordering::Relaxed),
        "running": state.running,
        "pid": state.pid,
        "startedAtMs": state.started_at_ms,
        "lastError": state.last_error,
        "lastExit": state.last_exit,
    })
}

pub fn start(app: &AppHandle) {
    let shared = app.state::<Shared>();
    shared.daemon_enabled.store(true, Ordering::Relaxed);
    shared.daemon_wake.notify_one();
    log("collector: start requested");
}

pub fn stop(app: &AppHandle) {
    let shared = app.state::<Shared>();
    shared.daemon_enabled.store(false, Ordering::Relaxed);
    if let Ok(mut guard) = shared.daemon_child.lock() {
        if let Some(child) = guard.as_mut() {
            let _ = child.start_kill();
        }
        *guard = None;
    }
    if let Ok(mut state) = shared.daemon.lock() {
        state.running = false;
        state.pid = None;
    }
    log("collector: stop requested");
}

/// 连续失败 3 次才告警，避免一次崩溃/重启就刷屏；key 按 5 分钟分桶去重。
fn notify_failure(app: &AppHandle, ton: &Ton, message: String) {
    let ton = ton.clone();
    let key = format!("collector-daemon-{}", now_ms() / 300_000);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        log(format!("collector: notify failure {message}"));
        let args = vec![
            "notify".into(),
            "--title".into(),
            "采集器异常".into(),
            "--body".into(),
            message,
            "--urgency".into(),
            "P2".into(),
            "--key".into(),
            key,
            "--source".into(),
            "collector".into(),
        ];
        let _ = ton.assistant(&args, Duration::from_secs(20)).await;
        crate::tray::update(&app, |tray| {
            tray.health = crate::tray::Health::Degraded;
            tray.message = "采集器异常".into();
        });
    });
}

/// Count one consecutive failure; notify at 3 and stop auto-restarting at the cap. The panel
/// start action re-enables the daemon with a fresh retry budget.
fn record_failure(app: &AppHandle, ton: &Ton, message: String, fail_streak: &mut u32) -> bool {
    *fail_streak += 1;
    if *fail_streak == 3 {
        notify_failure(app, ton, message);
    }
    if *fail_streak >= MAX_CONSECUTIVE_FAILURES {
        log(format!(
            "collector: stopped after {} consecutive failures",
            *fail_streak
        ));
        update(app, |state| {
            state.running = false;
            state.pid = None;
            state.last_error = Some("连续失败，已停止自动重启".into());
        });
        app.state::<Shared>()
            .daemon_enabled
            .store(false, Ordering::Relaxed);
        *fail_streak = 0;
        return true;
    }
    false
}

pub async fn run(app: AppHandle) {
    let mut backoff = 1_000u64;
    let mut fail_streak = 0u32;
    loop {
        let enabled = app.state::<Shared>().daemon_enabled.load(Ordering::Relaxed);
        if !enabled {
            fail_streak = 0;
            backoff = 1_000;
            tokio::time::sleep(Duration::from_secs(1)).await;
            continue;
        }
        let ton = app.state::<Shared>().ton.clone();
        let Some(ton) = ton else {
            update(&app, |state| {
                state.running = false;
                state.pid = None;
                state.last_error = Some("找不到 ton 可执行文件".into());
            });
            tokio::time::sleep(Duration::from_secs(5)).await;
            continue;
        };
        if let Err(error) = spawn(&app, &ton) {
            update(&app, |state| {
                state.running = false;
                state.pid = None;
                state.last_error = Some(error.clone());
            });
            log(format!("collector spawn failed: {error}"));
            if record_failure(
                &app,
                &ton,
                format!("采集器启动失败：{error}"),
                &mut fail_streak,
            ) {
                backoff = 1_000;
                continue;
            }
            tokio::time::sleep(Duration::from_millis(backoff)).await;
            backoff = (backoff * 2).min(30_000);
            continue;
        }
        backoff = 1_000;
        loop {
            tokio::time::sleep(Duration::from_millis(500)).await;
            let enabled = app.state::<Shared>().daemon_enabled.load(Ordering::Relaxed);
            if !enabled {
                stop(&app);
                break;
            }
            let exited = {
                let shared = app.state::<Shared>();
                let mut guard = match shared.daemon_child.lock() {
                    Ok(guard) => guard,
                    Err(_) => break,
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
                                state.last_error = Some(format!("collector exited with {code:?}"));
                            }
                        });
                        log(format!("collector exited code={code:?}"));
                        if code == Some(0) {
                            fail_streak = 0;
                        } else if record_failure(
                            &app,
                            &ton,
                            format!("采集器连续退出：{code:?}"),
                            &mut fail_streak,
                        ) {
                            backoff = 1_000;
                        }
                    }
                    Err(error) => {
                        update(&app, |state| {
                            state.running = false;
                            state.pid = None;
                            state.last_error = Some(error.clone());
                        });
                        log(format!("collector wait error: {error}"));
                        if record_failure(
                            &app,
                            &ton,
                            format!("采集器状态读取失败：{error}"),
                            &mut fail_streak,
                        ) {
                            backoff = 1_000;
                        }
                    }
                }
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(backoff)).await;
    }
}

fn spawn(app: &AppHandle, ton: &Ton) -> Result<(), String> {
    let mut command = ton.collector_command();
    command
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let mut child = command.spawn().map_err(|error| format!("启动采集器失败：{error}"))?;
    let pid = child.id();
    if let Some(stdout) = child.stdout.take() {
        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                log(format!("collector: {line}"));
            }
        });
    }
    if let Some(stderr) = child.stderr.take() {
        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                log(format!("collector: {line}"));
            }
        });
    }
    {
        let shared = app.state::<Shared>();
        let child_slot = shared.daemon_child.lock();
        if let Ok(mut guard) = child_slot {
            *guard = Some(child);
        }
        let state_slot = shared.daemon.lock();
        if let Ok(mut state) = state_slot {
            state.running = true;
            state.pid = pid;
            state.started_at_ms = now_ms();
            state.last_error = None;
            state.last_exit = None;
        }
    }
    log(format!("collector started pid={pid:?}"));
    Ok(())
}
