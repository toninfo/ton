//! Tray icon and menu. The icon is the Ton red T logo, plus a white dot (pending or error) or an
//! amber dot (degraded) in the corner.

use crate::state::{log, Shared};
use crate::{panel, scheduler};
use tauri::image::Image;
use tauri::menu::{IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use std::time::Duration;
use tauri::{AppHandle, Manager, Wry};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Health {
    #[default]
    Ok,
    Degraded,
    Error,
}

#[derive(Clone, Debug)]
pub struct TrayStatus {
    pub pending: u64,
    pub unread: u64,
    pub health: Health,
    /// Error or degradation summary for the tooltip.
    pub message: String,
    pub paused_until: Option<String>,
    /// Alternating phase for the unread-chat dot pulse.
    pub blink_on: bool,
}

impl Default for TrayStatus {
    fn default() -> Self {
        Self {
            pending: 0,
            unread: 0,
            health: Health::Ok,
            message: String::new(),
            paused_until: None,
            blink_on: true,
        }
    }
}

pub struct Tray {
    icon: TrayIcon,
}

/// The Ton red T logo, shared with the panel header and the web assets.
const LOGO_PNG: &[u8] = include_bytes!("../../ui/logo-64.png");

fn draw(dot: Option<[u8; 3]>) -> Image<'static> {
    let base = Image::from_bytes(LOGO_PNG).expect("embedded logo png");
    let width = base.width();
    let height = base.height();
    let mut rgba = base.rgba().to_vec();
    if let Some(color) = dot {
        let (cx, cy) = (width as f64 * 0.76, height as f64 * 0.24);
        let radius = width as f64 * 0.2;
        for y in 0..height {
            for x in 0..width {
                let distance =
                    ((x as f64 + 0.5 - cx).powi(2) + (y as f64 + 0.5 - cy).powi(2)).sqrt();
                let pixel = if distance <= radius {
                    [color[0], color[1], color[2], 255]
                } else if distance <= radius + 1.5 {
                    [72, 10, 12, 255]
                } else {
                    continue;
                };
                let offset = ((y * width + x) * 4) as usize;
                rgba[offset..offset + 4].copy_from_slice(&pixel);
            }
        }
    }
    Image::new_owned(rgba, width, height)
}

const WHITE: [u8; 3] = [255, 255, 255];
const YELLOW: [u8; 3] = [234, 179, 8];
const BLUE: [u8; 3] = [96, 165, 250];

fn dot_for(status: &TrayStatus, blink_on: bool) -> Option<[u8; 3]> {
    match status.health {
        Health::Error => Some(WHITE),
        Health::Degraded => Some(YELLOW),
        Health::Ok if status.unread > 0 && blink_on => Some(BLUE),
        Health::Ok if status.pending > 0 => Some(WHITE),
        Health::Ok => None,
    }
}

/// Fully transparent frame of the tray icon size (used for the off phase of the unread blink).
fn blank() -> Image<'static> {
    let base = Image::from_bytes(LOGO_PNG).expect("embedded logo png");
    let (width, height) = (base.width(), base.height());
    Image::new_owned(vec![0; (width * height * 4) as usize], width, height)
}

/// Open the panel on the live default tab. The cached tray count can lag a tick, so ask the CLI;
/// on failure fall back to the cached value.
fn open_default(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let shared = app.state::<Shared>();
        let cached = shared
            .tray_status
            .lock()
            .map(|status| status.pending > 0)
            .unwrap_or(false);
        let live = match shared.ton.clone() {
            Some(ton) => ton
                .assistant(
                    &["status".into(), "--json".into()],
                    crate::scheduler::SHORT_TIMEOUT,
                )
                .await
                .ok()
                .and_then(|output| {
                    output
                        .json
                        .as_ref()
                        .and_then(|json| json["counts"]["pending"].as_u64())
                        .map(|pending| pending > 0)
                }),
            None => None,
        };
        let unread = crate::bubbles::chat_unread_count() > 0;
        panel::open(
            &app,
            Some(if unread {
                "chat"
            } else if live.unwrap_or(cached) {
                "inbox"
            } else {
                "overview"
            }),
        );
    });
}

/// The Linux backend is a pure StatusNotifierItem (tray-icon's `ksni` feature). At login ton can
/// beat xfce4-panel's watcher host: the watcher name exists but no host is registered yet, and an
/// item registered before any host may not be picked up. Wait for the host before creating the
/// item; with the panel already running this returns at once.
#[cfg(target_os = "linux")]
fn wait_for_host() {
    use std::time::{Duration, Instant};

    let deadline = Instant::now() + Duration::from_secs(10);
    let mut waited = false;
    loop {
        if host_registered() == Some(true) {
            if waited {
                log("tray: StatusNotifier host is up");
            }
            return;
        }
        if Instant::now() >= deadline {
            log("tray: no StatusNotifier host after 10s, creating the indicator anyway");
            return;
        }
        if !waited {
            log("tray: waiting for the StatusNotifier host");
            waited = true;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

#[cfg(target_os = "linux")]
fn host_registered() -> Option<bool> {
    use gio::prelude::*;

    let connection = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE).ok()?;
    let reply = connection
        .call_sync(
            Some("org.kde.StatusNotifierWatcher"),
            "/StatusNotifierWatcher",
            "org.freedesktop.DBus.Properties",
            "Get",
            Some(
                &(
                    "org.kde.StatusNotifierWatcher",
                    "IsStatusNotifierHostRegistered",
                )
                    .to_variant(),
            ),
            None,
            gio::DBusCallFlags::NONE,
            500,
            gio::Cancellable::NONE,
        )
        .ok()?;
    let (value,): (gio::glib::Variant,) = reply.get()?;
    value.get::<bool>()
}

pub fn build(app: &AppHandle) -> tauri::Result<Tray> {
    #[cfg(target_os = "linux")]
    wait_for_host();
    let open = MenuItem::with_id(app, "open", "打开", true, None::<&str>)?;
    let tick = MenuItem::with_id(app, "tick", "执行", true, None::<&str>)?;
    let pause_hours = (1..=8)
        .map(|hours| {
            MenuItem::with_id(
                app,
                format!("pause_h{hours}"),
                format!("{hours} 小时"),
                true,
                None::<&str>,
            )
        })
        .collect::<tauri::Result<Vec<_>>>()?;
    let resume = MenuItem::with_id(app, "resume", "恢复", true, None::<&str>)?;
    let settings = MenuItem::with_id(app, "settings", "设置…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let pause_sep = PredefinedMenuItem::separator(app)?;
    let mut pause_items: Vec<&dyn IsMenuItem<Wry>> =
        pause_hours.iter().map(|item| item as _).collect();
    pause_items.push(&pause_sep);
    pause_items.push(&resume);
    let pause = Submenu::with_items(app, "暂停", true, &pause_items)?;
    let main_sep = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(
        app,
        &[&open, &pause, &tick, &main_sep, &settings, &quit],
    )?;
    let mut builder = TrayIconBuilder::with_id("ton")
        .icon(draw(None))
        .tooltip("Silen's Assistant")
        .menu(&menu)
        .show_menu_on_left_click(cfg!(target_os = "linux"))
        .on_menu_event(|app, event| on_menu(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            // Linux (SNI) has no double click, and Windows only gets one click before the menu
            // would open; treat a single left click as "open" everywhere. Right click opens the menu.
            let open = match event {
                TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                } => true,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } => true,
                _ => false,
            };
            if open {
                open_default(tray.app_handle());
            }
        });
    #[cfg(target_os = "linux")]
    {
        // SNI Title: the bold first tooltip line. The status text stays in ToolTip.description.
        builder = builder.title("Silen's Assistant");
    }
    let icon = builder.build(app)?;
    Ok(Tray { icon })
}

fn on_menu(app: &AppHandle, id: &str) {
    let app = app.clone();
    match id {
        "open" => open_default(&app),
        "settings" => panel::open(&app, Some("settings")),
        "tick" => app.state::<Shared>().wake.notify_one(),
        _ if id.starts_with("pause_h") => {
            let duration = format!("{}h", &id["pause_h".len()..]);
            tauri::async_runtime::spawn(
                async move { scheduler::pause(&app, Some(&duration)).await },
            );
        }
        "resume" => {
            tauri::async_runtime::spawn(async move { scheduler::pause(&app, None).await });
        }
        "quit" => app.exit(0),
        _ => {}
    }
}

/// Apply `change` to the tray status and redraw.
pub fn update(app: &AppHandle, change: impl FnOnce(&mut TrayStatus)) {
    let shared = app.state::<Shared>();
    let status = {
        let Ok(mut status) = shared.tray_status.lock() else {
            return;
        };
        change(&mut status);
        status.clone()
    };
    let Ok(tray) = shared.tray.lock() else { return };
    let Some(tray) = tray.as_ref() else { return };
    let _ = tray.icon.set_icon(Some(draw(dot_for(&status, status.blink_on))));
    // 第一行（SNI Title）由创建时的 tooltip 固定为「Silen's Assistant」；这里只给第二行状态。
    let mut tooltip = format!("待处理 {}", status.pending);
    if status.unread > 0 {
        tooltip.push_str(&format!(" · 对话新消息 {}", status.unread));
    }
    if let Some(until) = &status.paused_until {
        tooltip.push_str(&format!(
            " · 暂停至 {}",
            until.get(5..16).unwrap_or(until).replace('T', " ")
        ));
    }
    if !status.message.is_empty() {
        tooltip.push_str(&format!(" · {}", status.message));
    }
    let _ = tray.icon.set_tooltip(Some(tooltip));
}

/// Blink the whole tray icon (visible frame with dot / fully transparent frame) while there are
/// unread Shui messages or pending items, like a chat app's tray reminder. Both use the same
/// rhythm; unread messages get a blue dot, pending items a white dot. The tooltip and the panel's
/// 对话 tab carry the counts too.
pub async fn blink_loop(app: AppHandle) {
    let mut on = true;
    let mut was_blinking = false;
    loop {
        tokio::time::sleep(Duration::from_millis(650)).await;
        let shared = app.state::<Shared>();
        let mut status = match shared.tray_status.lock() {
            Ok(status) => status.clone(),
            Err(_) => continue,
        };
        let should_blink = status.pending > 0 || status.unread > 0;
        if !should_blink {
            if was_blinking || !on {
                was_blinking = false;
                on = true;
                if let Ok(tray) = shared.tray.lock() {
                    if let Some(tray) = tray.as_ref() {
                        let _ = tray.icon.set_icon(Some(draw(dot_for(&status, true))));
                    }
                };
            }
            continue;
        }
        was_blinking = true;
        on = !on;
        status.blink_on = on;
        let image = if on { draw(dot_for(&status, true)) } else { blank() };
        if let Ok(tray) = shared.tray.lock() {
            if let Some(tray) = tray.as_ref() {
                let _ = tray.icon.set_icon(Some(image));
            }
        };
    }
}
