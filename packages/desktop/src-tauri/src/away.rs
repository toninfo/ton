//! Away messages: when the user is locked out or idle, tell Shui about the new batch so she can
//! post it into the direct chat. The mobile PWA already receives Shui's messages (with Web Push),
//! so no separate phone notification command is needed anymore.

use crate::state::{log, Shared};
use serde_json::Value;
use tauri::{AppHandle, Manager};
use tokio::time::Duration;

const NOTIFY_TIMEOUT: Duration = Duration::from_secs(20);

fn text(item: &Value, key: &str) -> String {
    item[key].as_str().unwrap_or("").to_string()
}

/// Format the batch as a short message in Shui's voice.
pub fn build_message(items: &[Value]) -> String {
    let lines = items
        .iter()
        .enumerate()
        .map(|(index, item)| {
            let urgency = item["urgency"].as_str().unwrap_or("P3");
            let title = text(item, "title");
            let source = text(item, "source_label");
            let why = text(item, "why");
            let detail = if why.is_empty() {
                source
            } else if source.is_empty() {
                why
            } else {
                format!("{why}（{source}）")
            };
            format!(
                "{}. [{urgency}] {title}{}",
                index + 1,
                if detail.is_empty() {
                    String::new()
                } else {
                    format!(" — {detail}")
                }
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "你离开电脑时，我这边收到 {} 条新提醒：\n\n{}\n\n回来后再处理，或者直接在这里回复我。",
        items.len(),
        lines
    )
}

/// Ask Shui to put the away batch into the direct chat; the mobile gateway pushes it to iPhone.
pub async fn notify_assistant(app: &AppHandle, items: &[Value]) -> bool {
    if items.is_empty() {
        return false;
    }
    let shared = app.state::<Shared>();
    let Some(ton) = shared.ton.clone() else {
        log("away: ton CLI unavailable");
        return false;
    };
    let args = vec![
        "chat".to_string(),
        "notice".to_string(),
        "--text".to_string(),
        build_message(items),
        "--json".to_string(),
    ];
    match ton.assistant(&args, NOTIFY_TIMEOUT).await {
        Ok(output) if output.code == 0 => {
            log(format!("away: told assistant ({} item(s))", items.len()));
            true
        }
        Ok(output) => {
            let detail = output
                .stderr
                .lines()
                .next()
                .unwrap_or("")
                .to_string();
            log(format!("away: assistant exit {} {}", output.code, detail));
            false
        }
        Err(error) => {
            log(format!("away: {error}"));
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn builds_a_short_message() {
        let items = vec![
            json!({"title": "需求 #1", "why": "有人在等", "urgency": "P0", "source_label": "禅道"}),
            json!({"title": "需求 #2", "why": "", "urgency": "P2", "source_label": "邮件"}),
        ];
        let message = build_message(&items);
        assert!(message.contains("2 条新提醒"));
        assert!(message.contains("[P0] 需求 #1 — 有人在等（禅道）"));
        assert!(message.contains("[P2] 需求 #2 — 邮件"));
    }
}
