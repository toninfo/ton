//! ton-desktop: tray, timer and bubble windows for the ton proactive assistant.
//! No business logic and no database access: everything goes through `ton assistant ... --json`.
//!
//! Flags: `--hidden` (autostart: tray only), `--mock <file>` (`tick --mock`). A second instance,
//! whatever its flags, opens the panel in the running one.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod away;
mod bubble;
mod bubbles;
mod assistant_daemon;
mod daemon;
mod ipc;
mod panel;
mod platform;
mod position;
mod schedule;
mod scheduler;
mod state;
mod ton;
mod tray;
mod watch;

use state::{log, Mode, Shared};
use tauri::{Manager, RunEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};

struct Options {
    hidden: bool,
    mode: Mode,
}

fn parse_options(args: &[String]) -> Options {
    let mut options = Options {
        hidden: false,
        mode: Mode::Live,
    };
    let mut iter = args.iter().skip(1);
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--hidden" => options.hidden = true,
            "--mock" => {
                if let Some(path) = iter.next() {
                    options.mode = Mode::Mock(path.clone());
                }
            }
            _ => {}
        }
    }
    options
}

fn main() {
    platform::prepare_environment();
    let args: Vec<String> = std::env::args().collect();
    let options = parse_options(&args);
    let ton = ton::Ton::discover();
    match &ton {
        Some(ton) => log(format!("using {}", ton.describe())),
        None => log("ton not found (set TON_BIN or put ton on PATH)"),
    }
    let hidden = options.hidden;

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            panel::open(app, Some("chat"), None);
        }))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .setup(|app| {
            // Startup is automatic: keep the OS autostart entry enabled without a settings toggle.
            let launcher = app.autolaunch();
            if !launcher.is_enabled().unwrap_or(false) {
                if let Err(error) = launcher.enable() {
                    eprintln!("[ton-desktop] autostart enable failed: {error}");
                }
            }
            Ok(())
        })
        .manage(Shared::new(ton, options.mode))
        .invoke_handler(tauri::generate_handler![
            ipc::bubble_state,
            ipc::bubble_grown,
            ipc::bubble_resize,
            ipc::bubble_drag_start,
            ipc::bubble_drag_move,
            ipc::bubble_drag_end,
            ipc::bubble_card_closed,
            ipc::bubble_close,
            ipc::close_panel,
            ipc::open_panel,
            ipc::open_url,
            ipc::tick_now,
            ipc::assistant_state,
            ipc::chat_unread,
            ipc::inbox_unread,
            ipc::ton,
            ipc::portrait_set_base,
            ipc::portrait_reset_base,
            ipc::schedule,
            ipc::schedule_unseen,
            ipc::schedule_unseen_clear,
            ipc::autostart_state,
            ipc::set_autostart,
            ipc::daemon_state,
            ipc::daemon_start,
            ipc::daemon_stop,
            ipc::daemon_restart,
            ipc::daemon_logs,
            ipc::knowledge,
            ipc::mirror_status,
            ipc::fleet,
            ipc::mcp_config,
            ipc::mcp_info,
            ipc::mcp_clients,
            ipc::runtime_info,
            ipc::collector,
            ipc::memory_status,
            ipc::mirror,
            ipc::notify_test,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            let shared = app.state::<Shared>();
            let detected = platform::is_composited();
            shared.set_composited(platform::translucent());
            log(format!(
                "compositor: {} (bubble: {})",
                if detected { "yes" } else { "no" },
                if shared.composited() {
                    "translucent"
                } else {
                    "opaque, cut to shape"
                }
            ));
            let dpr = platform::webview_scale().unwrap_or(1.0);
            if let Ok(mut bubble) = shared.bubble.lock() {
                bubble.set_dpr(dpr);
            }
            log(format!("webview scale: {dpr:.3}"));
            match tray::build(&handle) {
                Ok(built) => {
                    if let Ok(mut slot) = shared.tray.lock() {
                        *slot = Some(built);
                    }
                }
                // No app indicator: keep running with windows only.
                Err(error) => log(format!("tray unavailable: {error}")),
            }
            tauri::async_runtime::spawn(scheduler::run(handle.clone()));
            tauri::async_runtime::spawn(tray::blink_loop(handle.clone()));
            tauri::async_runtime::spawn(schedule::run(handle.clone()));
            tauri::async_runtime::spawn(schedule::watch_loop(handle.clone()));
            tauri::async_runtime::spawn(watch::run(handle.clone()));
            tauri::async_runtime::spawn(bubbles::run(handle.clone()));
            tauri::async_runtime::spawn(daemon::run(handle.clone()));
            tauri::async_runtime::spawn(assistant_daemon::run(handle.clone()));
            if !hidden {
                panel::open(&handle, Some("chat"), None);
            }
            Ok(())
        })
        .build(tauri::generate_context!());
    let app = match app {
        Ok(app) => app,
        Err(error) => {
            log(format!("failed to start: {error}"));
            std::process::exit(1);
        }
    };
    app.run(|app, event| {
        match event {
            // Closing the last window must not quit the tray app; only the tray's 退出 does.
            RunEvent::ExitRequested {
                api, code: None, ..
            } => api.prevent_exit(),
            RunEvent::Exit => daemon::stop(app),
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_flags() {
        let args = |list: &[&str]| list.iter().map(|arg| arg.to_string()).collect::<Vec<_>>();
        let options = parse_options(&args(&[
            "ton-desktop",
            "--hidden",
            "--mock",
            "/tmp/batch.json",
        ]));
        assert!(options.hidden);
        assert_eq!(options.mode, Mode::Mock("/tmp/batch.json".into()));
        assert_eq!(parse_options(&args(&["ton-desktop"])).mode, Mode::Live);
    }
}
