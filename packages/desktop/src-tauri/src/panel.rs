//! The panel: inbox, history, decision log, stats and prefs. A normal window, created on demand,
//! hidden when closed, and destroyed only after it has stayed hidden for two hours. Its last outer
//! position and inner size (physical pixels) are remembered in `~/.ton/agent/panel-window.json`; a
//! saved spot that no longer lands on a monitor is discarded.

use crate::state::log;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

pub const LABEL: &str = "panel";
const DEFAULT_SIZE: (f64, f64) = (900.0, 660.0);
/// Keep the hidden webview alive this long so reopening preserves page state.
const HIDE_TTL: Duration = Duration::from_secs(2 * 60 * 60);

/// Bumped on every open/hide. A pending destroy timer only fires while its generation is current.
static HIDE_GENERATION: AtomicU64 = AtomicU64::new(0);

fn next_generation() -> u64 {
    HIDE_GENERATION.fetch_add(1, Ordering::SeqCst) + 1
}

#[derive(Clone, Copy, Deserialize, Serialize)]
struct Geometry {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

fn geometry_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .home_dir()
        .ok()
        .map(|home| home.join(".ton/agent/panel-window.json"))
}

fn restore(app: &AppHandle) -> Option<Geometry> {
    let text = std::fs::read_to_string(geometry_path(app)?).ok()?;
    let geometry: Geometry = serde_json::from_str(&text).ok()?;
    // Keep it only when the top-left corner is still on some monitor, so unplugging a display does
    // not leave the panel off-screen.
    let visible = app.available_monitors().ok()?.iter().any(|monitor| {
        let origin = monitor.position();
        let size = monitor.size();
        let (right, bottom) = (origin.x + size.width as i32, origin.y + size.height as i32);
        geometry.x >= origin.x
            && geometry.x < right
            && geometry.y >= origin.y
            && geometry.y < bottom
    });
    visible.then_some(geometry)
}

fn save(app: &AppHandle, window: &WebviewWindow) {
    let (Ok(position), Ok(size)) = (window.outer_position(), window.inner_size()) else {
        return;
    };
    let geometry = Geometry {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
    };
    let Some(path) = geometry_path(app) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let json = serde_json::to_string(&geometry).unwrap_or_default();
    if let Err(error) = std::fs::write(&path, json) {
        log(format!("panel geometry: {error}"));
    }
}

pub fn open(app: &AppHandle, tab: Option<&str>, focus: Option<&str>) {
    // Opening the panel cancels any pending "destroy after hidden" timer.
    next_generation();
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        if let Some(focus) = focus.filter(|value| !value.trim().is_empty()) {
            let _ = app.emit_to(LABEL, "panel-focus", focus);
        } else if let Some(tab) = tab {
            let _ = app.emit_to(LABEL, "panel-tab", tab);
        }
        return;
    }
    let path = if let Some(focus) = focus.filter(|value| !value.trim().is_empty()) {
        format!("panel.html?focus={}#activity", focus.trim())
    } else {
        match tab {
            Some(tab) => format!("panel.html#{tab}"),
            None => "panel.html".to_string(),
        }
    };
    let geometry = restore(app);
    // Match the tray's mark, transparent so the titlebar background shows through.
    let icon = tauri::image::Image::from_bytes(include_bytes!("../../ui/logo-mark.png")).ok();
    let builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App(path.into()))
        .title("")
        .inner_size(DEFAULT_SIZE.0, DEFAULT_SIZE.1)
        .min_inner_size(680.0, 480.0)
        .center();
    let built = match icon {
        Some(icon) => builder.icon(icon).and_then(|builder| builder.build()),
        None => builder.build(),
    };
    let window = match built {
        Ok(window) => window,
        Err(error) => {
            log(format!("panel window: {error}"));
            return;
        }
    };
    if let Some(geometry) = geometry {
        let _ = window.set_size(PhysicalSize::new(geometry.width, geometry.height));
        let _ = window.set_position(PhysicalPosition::new(geometry.x, geometry.y));
    }
    let handle = app.clone();
    let event_window = window.clone();
    window.on_window_event(move |event| {
        let WindowEvent::CloseRequested { api, .. } = event else {
            return;
        };
        save(&handle, &event_window);
        api.prevent_close();
        let _ = event_window.hide();
        // Close means hide: keep the webview (and its page state) for two hours. Opening the panel
        // bumps the generation, so only an untouched hidden window gets destroyed.
        let generation = next_generation();
        let app = handle.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(HIDE_TTL).await;
            if HIDE_GENERATION.load(Ordering::SeqCst) != generation {
                return;
            }
            let Some(window) = app.get_webview_window(LABEL) else {
                return;
            };
            if window.is_visible().unwrap_or(false) {
                return;
            }
            let _ = window.destroy();
        });
    });
}
