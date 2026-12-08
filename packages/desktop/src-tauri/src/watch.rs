//! Generic log sentinel loop: every 15 minutes `ton watch scan --json` reads new log bytes and
//! may dispatch one detached self-heal. The CLI owns cursors, budgets and the fix prompt.

use crate::scheduler::SHORT_TIMEOUT;
use crate::state::log;
use std::time::Duration;
use tauri::{AppHandle, Manager};

const STARTUP_DELAY: Duration = Duration::from_secs(120);
const INTERVAL: Duration = Duration::from_secs(15 * 60);
const ERROR_DELAY: Duration = Duration::from_secs(60);

pub async fn run(app: AppHandle) {
    tokio::time::sleep(STARTUP_DELAY).await;
    loop {
        let shared = app.state::<crate::state::Shared>();
        let Some(ton) = shared.ton.clone() else {
            tokio::time::sleep(ERROR_DELAY).await;
            continue;
        };
        match ton
            .watch(&["scan".into(), "--json".into()], SHORT_TIMEOUT)
            .await
        {
            Ok(output) if output.code == 0 => {
                if let Some(json) = output.json.as_ref() {
                    if let Some(dispatched) = json.get("dispatched") {
                        log(format!(
                            "watch scan: dispatched {}",
                            dispatched
                                .get("signature")
                                .and_then(|v| v.as_str())
                                .unwrap_or("?")
                        ));
                    } else if let Some(skipped) = json.get("skipped").and_then(|v| v.as_str()) {
                        log(format!("watch scan: {skipped}"));
                    }
                }
            }
            Ok(output) => log(format!(
                "watch scan: exit {} {}",
                output.code, output.stderr
            )),
            Err(error) => log(format!("watch scan: {error}")),
        }
        tokio::time::sleep(INTERVAL).await;
    }
}
