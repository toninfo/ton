//! Bubbles queued by detached auto tasks.
//!
//! The scheduler only bubbles the batch its own tick produced. A coding agent started by that tick
//! runs for minutes and reports progress through `ton assistant notify --bubble`, which drops a JSON
//! file into `~/.ton/agent/assistant/bubbles/`. This task polls that directory and presents each
//! file through the same bubble window, then deletes it. Files older than six hours are discarded so
//! a crashed queue cannot replay stale progress after a restart.

use crate::state::{log, Shared};
use crate::{bubble, platform};
use serde_json::Value;
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Manager};

const POLL: Duration = Duration::from_secs(5);
const MAX_AGE: Duration = Duration::from_secs(6 * 3600);

fn expand_home(raw: std::ffi::OsString) -> PathBuf {
    let path = PathBuf::from(raw);
    let text = path.to_string_lossy().to_string();
    if let Some(rest) = text.strip_prefix("~/") {
        if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            return PathBuf::from(home).join(rest);
        }
    }
    path
}

fn agent_dir() -> Option<PathBuf> {
    match std::env::var_os("TON_CODING_AGENT_DIR") {
        Some(dir) => Some(expand_home(dir)),
        None => {
            let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
            Some(PathBuf::from(home).join(".ton").join("agent"))
        }
    }
}

fn bubble_dir() -> Option<PathBuf> {
    Some(agent_dir()?.join("assistant").join("bubbles"))
}

/// Unread chat-message count written by `ton assistant chat` (cheap JSON file, no CLI spawn).
pub fn chat_unread_count() -> u64 {
    let Some(path) = agent_dir().map(|dir| dir.join("assistant").join("chat-unread.json")) else {
        return 0;
    };
    let Ok(text) = fs::read_to_string(path) else {
        return 0;
    };
    let Ok(value) = serde_json::from_str::<Value>(&text) else {
        return 0;
    };
    value.get("count").and_then(Value::as_u64).unwrap_or(0)
}

pub async fn run(app: AppHandle) {
    loop {
        drain(&app).await;
        sync_chat_unread(&app);
        tokio::time::sleep(POLL).await;
    }
}

fn sync_chat_unread(app: &AppHandle) {
    let count = chat_unread_count();
    let shared = app.state::<Shared>();
    let changed = shared
        .tray_status
        .lock()
        .map(|status| status.unread != count)
        .unwrap_or(false);
    if changed {
        crate::tray::update(app, |tray| {
            tray.unread = count;
            tray.blink_on = true;
        });
    }
}

async fn drain(app: &AppHandle) {
    let Some(dir) = bubble_dir() else {
        return;
    };
    let Ok(entries) = fs::read_dir(&dir) else {
        return;
    };
    let mut files: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .collect();
    if files.is_empty() {
        return;
    }
    files.sort();
    let shared = app.state::<Shared>();
    let config = shared.config();
    let suppression = {
        let fullscreen = config.suppress_fullscreen;
        let locked = config.suppress_locked;
        let idle = config.idle_minutes;
        tokio::task::spawn_blocking(move || platform::suppression(fullscreen, locked, idle))
            .await
            .unwrap_or_default()
    };
    let held = suppression.reason();
    for path in files {
        let age = fs::metadata(&path)
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|time| SystemTime::now().duration_since(time).ok());
        let stale = age.is_some_and(|age| age > MAX_AGE);
        let content = fs::read_to_string(&path).ok();
        // Delete before presenting: a bad file must not be retried forever.
        let _ = fs::remove_file(&path);
        if stale {
            continue;
        }
        if let Some(reason) = &held {
            log(format!("auto bubble held back ({reason}): {}", path.display()));
            continue;
        }
        let Some(text) = content else { continue };
        match serde_json::from_str::<Value>(&text) {
            Ok(item) => bubble::present(app, vec![item]).await,
            Err(error) => log(format!("auto bubble {}: {error}", path.display())),
        }
    }
}
