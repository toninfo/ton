use crate::bubble::BubbleState;
use crate::ton::Ton;
use crate::tray::{Tray, TrayStatus};
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tokio::sync::Notify;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Mode {
    Live,
    /// `ton assistant tick --mock <file>`: real commands, fixture candidates.
    Mock(String),
}

/// The `desktop` block of `ton assistant status --json` (defaults until the first status call).
#[derive(Clone, Debug)]
pub struct DesktopConfig {
    pub tick_minutes: u64,
    pub collapse_minutes: u64,
    pub p0_max_minutes: u64,
    pub max_cards: usize,
    pub idle_minutes: u64,
    pub suppress_fullscreen: bool,
    pub suppress_locked: bool,
    pub away_notify_enabled: bool,
    pub away_notify_command: String,
    pub away_notify_min_urgency: String,
}

impl Default for DesktopConfig {
    fn default() -> Self {
        DesktopConfig {
            tick_minutes: 30,
            collapse_minutes: 10,
            p0_max_minutes: 30,
            max_cards: 3,
            idle_minutes: 10,
            suppress_fullscreen: true,
            suppress_locked: true,
            away_notify_enabled: false,
            away_notify_command: String::new(),
            away_notify_min_urgency: "P1".to_string(),
        }
    }
}

impl DesktopConfig {
    pub fn from_status(status: &Value) -> DesktopConfig {
        let defaults = DesktopConfig::default();
        let desktop = &status["desktop"];
        let number = |key: &str, fallback: u64| {
            desktop[key]
                .as_u64()
                .filter(|value| *value > 0)
                .unwrap_or(fallback)
        };
        let flag = |key: &str, fallback: bool| desktop[key].as_bool().unwrap_or(fallback);
        DesktopConfig {
            tick_minutes: number("tickMinutes", defaults.tick_minutes).max(5),
            collapse_minutes: number("collapseMinutes", defaults.collapse_minutes),
            p0_max_minutes: number("p0MaxMinutes", defaults.p0_max_minutes),
            max_cards: number("maxCardsPerWindow", defaults.max_cards as u64).min(3) as usize,
            idle_minutes: desktop["idleMinutes"]
                .as_u64()
                .unwrap_or(defaults.idle_minutes),
            suppress_fullscreen: flag("suppressFullscreen", defaults.suppress_fullscreen),
            suppress_locked: flag("suppressLocked", defaults.suppress_locked),
            away_notify_enabled: desktop["awayNotify"]["enabled"]
                .as_bool()
                .unwrap_or(defaults.away_notify_enabled),
            away_notify_command: desktop["awayNotify"]["command"]
                .as_str()
                .unwrap_or(&defaults.away_notify_command)
                .to_string(),
            away_notify_min_urgency: desktop["awayNotify"]["minUrgency"]
                .as_str()
                .unwrap_or(&defaults.away_notify_min_urgency)
                .to_string(),
        }
    }
}

/// The scheduler's live state, shown in the panel's activity tab. Not persisted: state.db keeps the
/// durable history (`runs` / events); this only answers "is ton working right now".
#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct AssistantState {
    pub running: bool,
    /// Epoch milliseconds of the start of the current or last round; 0 = never.
    pub started_at_ms: u64,
    pub last_finished_at_ms: u64,
    pub last_exit_code: Option<i32>,
    pub last_decision: Option<String>,
    pub last_reason: Option<String>,
}

pub struct Shared {
    pub ton: Option<Ton>,
    pub mode: Mode,
    composited: AtomicBool,
    pub config: Mutex<DesktopConfig>,
    pub bubble: Mutex<BubbleState>,
    pub tray: Mutex<Option<Tray>>,
    pub tray_status: Mutex<TrayStatus>,
    pub assistant: Mutex<AssistantState>,
    /// Collector daemon status shown by the panel/tray.
    pub daemon: Mutex<DaemonState>,
    /// Whether the supervisor should keep the collector daemon running.
    pub daemon_enabled: AtomicBool,
    /// Live child handle; the supervisor polls it and stop kills it here.
    pub daemon_child: Mutex<Option<tokio::process::Child>>,
    /// "执行" wakes the assistant scheduler early and forces the next round past reminder throttles.
    pub wake: Notify,
    /// Set by the manual 执行 button; the next round passes `--force` and clears it.
    pub force_tick: AtomicBool,
    /// Schedule edits wake the due-job loop early.
    pub schedule_wake: Notify,
    /// Start/stop wakes the daemon supervisor immediately.
    pub daemon_wake: Notify,
    /// Assistant daemon status (the tick loop managed from the settings page).
    pub assistant_daemon: Mutex<AssistantDaemonState>,
    /// Whether the desktop supervisor should keep the assistant daemon running.
    pub assistant_daemon_enabled: AtomicBool,
    pub assistant_daemon_child: Mutex<Option<tokio::process::Child>>,
    /// Start/stop wakes the assistant daemon supervisor immediately.
    pub assistant_daemon_wake: Notify,
}

#[derive(Clone, Debug, Default)]
pub struct AssistantDaemonState {
    pub running: bool,
    pub pid: Option<u32>,
    pub started_at_ms: u64,
    pub last_error: Option<String>,
    pub last_exit: Option<i32>,
}

#[derive(Clone, Debug, Default)]
pub struct DaemonState {
    pub running: bool,
    pub pid: Option<u32>,
    pub started_at_ms: u64,
    pub last_error: Option<String>,
    pub last_exit: Option<i32>,
}

impl Shared {
    pub fn new(ton: Option<Ton>, mode: Mode) -> Shared {
        let assistant = AssistantState::default();
        Shared {
            ton,
            mode,
            composited: AtomicBool::new(true),
            config: Mutex::new(DesktopConfig::default()),
            bubble: Mutex::new(BubbleState::default()),
            tray: Mutex::new(None),
            tray_status: Mutex::new(TrayStatus::default()),
            assistant: Mutex::new(assistant),
            daemon: Mutex::new(DaemonState::default()),
            daemon_enabled: AtomicBool::new(true),
            daemon_child: Mutex::new(None),
            wake: Notify::new(),
            force_tick: AtomicBool::new(false),
            schedule_wake: Notify::new(),
            daemon_wake: Notify::new(),
            assistant_daemon: Mutex::new(AssistantDaemonState::default()),
            assistant_daemon_enabled: AtomicBool::new(false),
            assistant_daemon_child: Mutex::new(None),
            assistant_daemon_wake: Notify::new(),
        }
    }

    pub fn composited(&self) -> bool {
        self.composited.load(Ordering::Relaxed)
    }

    pub fn set_composited(&self, value: bool) {
        self.composited.store(value, Ordering::Relaxed);
    }

    pub fn config(&self) -> DesktopConfig {
        self.config
            .lock()
            .map(|config| config.clone())
            .unwrap_or_default()
    }

    pub fn assistant_state(&self) -> AssistantState {
        self.assistant
            .lock()
            .map(|state| state.clone())
            .unwrap_or_default()
    }

    /// Ignore a poisoned or busy lock: the activity strip is cosmetic, the round must go on.
    pub fn set_assistant(&self, change: impl FnOnce(&mut AssistantState)) {
        if let Ok(mut state) = self.assistant.lock() {
            change(&mut state);
        }
    }
}

pub fn log(message: impl AsRef<str>) {
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0);
    eprintln!("[ton-desktop {seconds}] {}", message.as_ref());
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_desktop_settings_from_status() {
        let config = DesktopConfig::from_status(&json!({
            "desktop": { "tickMinutes": 1, "collapseMinutes": 5, "maxCardsPerWindow": 9, "idleMinutes": 0, "suppressLocked": false }
        }));
        assert_eq!(config.tick_minutes, 5);
        assert_eq!(config.collapse_minutes, 5);
        assert_eq!(config.max_cards, 3);
        assert_eq!(config.idle_minutes, 0);
        assert!(!config.suppress_locked);
        assert!(config.suppress_fullscreen);
        assert_eq!(DesktopConfig::from_status(&json!({})).tick_minutes, 30);
    }
}
