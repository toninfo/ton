//! Due-job loop: the shell only calls `ton schedule run-due --json`; scheduling, claiming and
//! execution stay in the CLI. Sleeps at most a minute so a job added in the terminal is picked up
//! promptly; edits in the panel wake it immediately.

use crate::scheduler::SHORT_TIMEOUT;
use crate::state::{log, Shared};
use crate::tray;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Duration;
use tauri::{AppHandle, Manager};

const STARTUP_DELAY: Duration = Duration::from_secs(10);
const ERROR_DELAY: Duration = Duration::from_secs(60);
const MIN_SLEEP_MS: u64 = 5_000;
const MAX_SLEEP_MS: u64 = 60_000;

pub fn sleep_for(next_run_in_ms: Option<u64>, more: bool) -> Duration {
    if more {
        return Duration::from_secs(1);
    }
    let wait = next_run_in_ms
        .unwrap_or(MAX_SLEEP_MS)
        .clamp(MIN_SLEEP_MS, MAX_SLEEP_MS);
    Duration::from_millis(wait + 1_000)
}

pub async fn run(app: AppHandle) {
    tokio::time::sleep(STARTUP_DELAY).await;
    loop {
        let shared = app.state::<crate::state::Shared>();
        let Some(ton) = shared.ton.clone() else {
            tokio::time::sleep(ERROR_DELAY).await;
            continue;
        };
        match ton
            .schedule(&["run-due".into(), "--json".into()], SHORT_TIMEOUT, None)
            .await
        {
            Ok(output) => {
                if output.code != 0 {
                    log(format!(
                        "schedule run-due: exit {} {}",
                        output.code, output.stderr
                    ));
                    tokio::time::sleep(ERROR_DELAY).await;
                    continue;
                }
                if let Some(error) = output
                    .json
                    .as_ref()
                    .and_then(|json| json.get("error"))
                    .and_then(|v| v.as_str())
                {
                    log(format!("schedule run-due: {error}"));
                }
                // A failed run first goes to a repair pass; notify only when repair cannot fix it.
                if let Some(failures) = output
                    .json
                    .as_ref()
                    .and_then(|json| json.get("failures"))
                    .and_then(|v| v.as_array())
                {
                    for failure in failures {
                        let run_id = failure["runId"].as_u64().unwrap_or(0);
                        let name = failure["name"].as_str().unwrap_or("未命名任务");
                        let status = failure["status"].as_str().unwrap_or("failed");
                        let error = failure["error"].as_str().unwrap_or("");
                        let repair_args: Vec<String> = vec![
                            "repair".into(),
                            run_id.to_string(),
                            "--detach".into(),
                            "--json".into(),
                        ];
                        match ton.schedule(&repair_args, SHORT_TIMEOUT, None).await {
                            Ok(output) if output.code == 0 => {
                                log(format!("schedule repair started for run #{run_id}"));
                            }
                            Ok(output) => {
                                log(format!(
                                    "schedule repair skipped/failed for run #{run_id}: {} {}",
                                    output.code, output.stderr
                                ));
                                let args: Vec<String> = vec![
                                    "notify".into(),
                                    "--title".into(),
                                    format!("定时任务失败：{name}"),
                                    "--body".into(),
                                    if error.is_empty() {
                                        format!("{status} · run #{run_id}（自动修复未完成）")
                                    } else {
                                        format!(
                                            "{status} · {error} · run #{run_id}（自动修复未完成）"
                                        )
                                    },
                                    "--urgency".into(),
                                    "P2".into(),
                                    "--key".into(),
                                    format!("schedule-repair-{run_id}"),
                                    "--source".into(),
                                    "schedule".into(),
                                    "--ref".into(),
                                    failure["jobId"].as_str().unwrap_or("").to_string(),
                                ];
                                if let Err(error) = ton.assistant(&args, SHORT_TIMEOUT).await {
                                    log(format!("schedule failure notify: {error}"));
                                }
                            }
                            Err(error) => {
                                log(format!("schedule repair run #{run_id}: {error}"));
                            }
                        }
                    }
                }
                let more = output
                    .json
                    .as_ref()
                    .and_then(|json| json.get("more"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let next = output
                    .json
                    .as_ref()
                    .and_then(|json| json.get("nextRunInMs"))
                    .and_then(|v| v.as_u64());
                tokio::select! {
                    _ = tokio::time::sleep(sleep_for(next, more)) => {}
                    _ = shared.schedule_wake.notified() => {}
                }
            }
            Err(error) => {
                log(format!("schedule run-due: {error}"));
                tokio::time::sleep(ERROR_DELAY).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sleeps_between_five_seconds_and_a_minute() {
        assert_eq!(sleep_for(None, false), Duration::from_secs(61));
        assert_eq!(sleep_for(Some(0), false), Duration::from_secs(6));
        assert_eq!(sleep_for(Some(120_000), false), Duration::from_secs(61));
        assert_eq!(sleep_for(Some(30_000), true), Duration::from_secs(1));
    }
}


const WATCH_INTERVAL: Duration = Duration::from_secs(15);

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct ScheduleRunState {
    #[serde(default)]
    run_id: Option<u64>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    gate_error: bool,
    #[serde(default)]
    run_at: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct ScheduleFailure {
    job_id: String,
    run_id: u64,
    name: String,
    error: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct ScheduleWatchFile {
    #[serde(default)]
    jobs: HashMap<String, ScheduleRunState>,
    #[serde(default)]
    failures: HashMap<String, ScheduleFailure>,
}

fn is_failed_status(status: Option<&str>) -> bool {
    matches!(status, Some("failed" | "error" | "timeout"))
}

fn is_gate_error(error: Option<&str>) -> bool {
    error
        .map(|value| value.starts_with("gate ") || value.starts_with("gated "))
        .unwrap_or(false)
}

fn analyze_watch(previous: &ScheduleWatchFile, jobs: &[Value], first_run: bool) -> ScheduleWatchFile {
    let mut next = ScheduleWatchFile::default();
    let mut failures = previous.failures.clone();
    for job in jobs {
        let Some(id) = job["id"].as_str().filter(|value| !value.is_empty()) else {
            continue;
        };
        let enabled = job["enabled"].as_bool().unwrap_or(true);
        let run_id = job["last_run_id"].as_u64();
        let status = job["last_run_status"].as_str().map(str::to_string);
        let error = job["last_error"].as_str().map(str::to_string);
        let run_at = job["last_run_at"].as_str().map(str::to_string);
        let gate_error = is_gate_error(error.as_deref());
        let failed = is_failed_status(status.as_deref()) && run_id.is_some();
        let earlier = previous.jobs.get(id);
        if !enabled {
            failures.remove(id);
        } else if let Some(earlier) = earlier {
            if earlier.gate_error && is_failed_status(earlier.status.as_deref()) {
                if let Some(earlier_run) = earlier.run_id {
                    let still_gate_failure = gate_error && failed && earlier_run == run_id.unwrap_or(u64::MAX);
                    if !still_gate_failure
                        && failures
                            .get(id)
                            .map(|failure| failure.run_id == earlier_run)
                            .unwrap_or(false)
                    {
                        failures.remove(id);
                    }
                }
            }
            if !first_run && failed {
                let became_failed = match earlier.run_id == run_id {
                    true => !is_failed_status(earlier.status.as_deref()),
                    false => match (earlier.run_at.as_deref(), run_at.as_deref()) {
                        (Some(previous_at), Some(current_at)) => current_at > previous_at,
                        _ => true,
                    },
                };
                if became_failed {
                    failures.insert(
                        id.to_string(),
                        ScheduleFailure {
                            job_id: id.to_string(),
                            run_id: run_id.unwrap_or(0),
                            name: job["name"].as_str().unwrap_or("未命名任务").to_string(),
                            error: error.clone().unwrap_or_default(),
                        },
                    );
                }
            }
        } else if !first_run && failed {
            failures.insert(
                id.to_string(),
                ScheduleFailure {
                    job_id: id.to_string(),
                    run_id: run_id.unwrap_or(0),
                    name: job["name"].as_str().unwrap_or("未命名任务").to_string(),
                    error: error.clone().unwrap_or_default(),
                },
            );
        }
        next.jobs.insert(
            id.to_string(),
            ScheduleRunState {
                run_id,
                status,
                gate_error,
                run_at,
            },
        );
    }
    failures.retain(|id, _| next.jobs.contains_key(id));
    next.failures = failures;
    next
}

fn watchdog_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .home_dir()
        .ok()
        .map(|home| home.join(".ton/agent/schedule-watch.json"))
}

fn read_watch_file(app: &AppHandle) -> Option<ScheduleWatchFile> {
    let path = watchdog_path(app)?;
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<ScheduleWatchFile>(&text).ok()
}

fn save_watch_file(app: &AppHandle, state: &ScheduleWatchFile) {
    let Some(path) = watchdog_path(app) else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let Ok(text) = serde_json::to_string_pretty(state) else {
        return;
    };
    if let Err(error) = std::fs::write(&path, format!("{text}\n")) {
        log(format!("schedule watch save: {error}"));
    }
}

async fn poll_failures(app: &AppHandle) {
    let Some(ton) = app.state::<Shared>().ton.clone() else {
        return;
    };
    let Ok(output) = ton
        .schedule(
            &["list".into(), "--json".into()],
            SHORT_TIMEOUT,
            None,
        )
        .await
    else {
        return;
    };
    if output.code != 0 {
        return;
    }
    let Some(jobs) = output
        .json
        .as_ref()
        .and_then(|json| json.get("jobs"))
        .and_then(Value::as_array)
    else {
        return;
    };
    let stored = read_watch_file(app);
    let first_run = stored.is_none();
    let previous = stored.unwrap_or_default();
    let next = analyze_watch(&previous, jobs, first_run);
    save_watch_file(app, &next);
    let count = next.failures.len() as u64;
    tray::update(app, |tray| tray.schedule_failures = count);
}

pub async fn watch_loop(app: AppHandle) {
    loop {
        poll_failures(&app).await;
        tokio::time::sleep(WATCH_INTERVAL).await;
    }
}

pub fn unseen_json(app: &AppHandle) -> Value {
    let Some(watch) = read_watch_file(app) else {
        return json!({"count": 0, "failures": []});
    };
    let mut failures: Vec<&ScheduleFailure> = watch.failures.values().collect();
    failures.sort_by_key(|failure| (failure.run_id, failure.job_id.clone()));
    let items: Vec<Value> = failures
        .iter()
        .map(|failure| {
            json!({
                "job_id": failure.job_id,
                "run_id": failure.run_id,
                "name": failure.name,
                "error": failure.error,
            })
        })
        .collect();
    json!({"count": items.len(), "failures": items})
}

pub fn clear_unseen(app: &AppHandle, job_id: Option<&str>, run_id: Option<u64>) -> Value {
    let Some(mut watch) = read_watch_file(app) else {
        return json!({"ok": true, "removed": false, "count": 0});
    };
    let removed = match job_id {
        Some(job_id) => match run_id {
            Some(run_id) => match watch.failures.get(job_id) {
                Some(failure) if failure.run_id == run_id => watch.failures.remove(job_id).is_some(),
                _ => false,
            },
            None => watch.failures.remove(job_id).is_some(),
        },
        None => {
            let had = !watch.failures.is_empty();
            watch.failures.clear();
            had
        }
    };
    if removed {
        save_watch_file(app, &watch);
    }
    let count = watch.failures.len() as u64;
    tray::update(app, |tray| tray.schedule_failures = count);
    json!({"ok": true, "removed": removed, "count": count})
}

#[cfg(test)]
mod watch_tests {
    use super::*;

    fn job(id: &str, run_id: u64, status: &str, error: Option<&str>, run_at: &str) -> Value {
        json!({
            "id": id,
            "name": "巡检",
            "enabled": true,
            "last_run_id": run_id,
            "last_run_status": status,
            "last_error": error,
            "last_run_at": run_at,
        })
    }

    #[test]
    fn first_run_only_sets_baseline() {
        let jobs = vec![job("j", 1, "failed", Some("exit 1"), "2026-12-31T09:00:00Z")];
        let state = analyze_watch(&ScheduleWatchFile::default(), &jobs, true);
        assert!(state.failures.is_empty());
        assert_eq!(state.jobs["j"].run_id, Some(1));
    }

    #[test]
    fn detects_new_failure_and_clears_recovered_gate_failure() {
        let baseline = ScheduleWatchFile {
            jobs: HashMap::from([(
                "j".to_string(),
                ScheduleRunState {
                    run_id: Some(1),
                    status: Some("ok".to_string()),
                    gate_error: false,
                    run_at: Some("2026-12-30T09:00:00Z".to_string()),
                },
            )]),
            failures: HashMap::new(),
        };
        let gate_jobs = vec![job(
            "j",
            2,
            "error",
            Some("gate exit 1: upstream"),
            "2026-12-31T09:00:00Z",
        )];
        let gated = analyze_watch(&baseline, &gate_jobs, false);
        assert_eq!(gated.failures["j"].run_id, 2);
        let recovered = vec![job("j", 1, "ok", None, "2026-12-30T09:00:00Z")];
        let after = analyze_watch(&gated, &recovered, false);
        assert!(after.failures.is_empty());
    }

    #[test]
    fn does_not_mark_restored_older_failure_as_new() {
        let previous = ScheduleWatchFile {
            jobs: HashMap::from([(
                "j".to_string(),
                ScheduleRunState {
                    run_id: Some(5),
                    status: Some("error".to_string()),
                    gate_error: true,
                    run_at: Some("2026-12-31T09:00:00Z".to_string()),
                },
            )]),
            failures: HashMap::new(),
        };
        let jobs = vec![job("j", 4, "failed", Some("exit 1"), "2026-12-30T09:00:00Z")];
        let next = analyze_watch(&previous, &jobs, false);
        assert!(next.failures.is_empty());
    }
}
