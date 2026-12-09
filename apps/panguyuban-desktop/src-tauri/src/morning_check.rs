//! Daily morning check: fetches the official Node.js core vulnerability index and
//! release metadata, then asks the user's chosen agent (`claude` or `antigravity`)
//! to summarize the latest CVEs and recommended upgrades for Overview.

use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use agent_runtime::runtime_for;
use chrono::Local;
use panguyuban_core::storage::SqliteStore;
use serde::{Deserialize, Serialize};
use serde_json::Value;

const STORAGE_KEY: &str = "morning_check";
const VULN_INDEX_URL: &str =
    "https://raw.githubusercontent.com/nodejs/security-wg/main/vuln/core/index.json";
const NODE_DIST_URL: &str = "https://nodejs.org/dist/index.json";
const FETCH_TIMEOUT: Duration = Duration::from_secs(20);
const AGENT_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_ADVISORIES_IN_PROMPT: usize = 8;

static RUNNING: AtomicBool = AtomicBool::new(false);

struct RunGuard;
impl Drop for RunGuard {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::SeqCst);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MorningCheckConfig {
    pub enabled: bool,
    /// `"claude"` or `"antigravity"`.
    pub harness: String,
    /// Local 24-hour time `"HH:MM"`, e.g. `"08:00"`.
    pub time: String,
}

impl Default for MorningCheckConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            harness: "claude".into(),
            time: "08:00".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NodeAdvisoryItem {
    pub cve: String,
    pub severity: String,
    pub title: String,
    pub affected: String,
    pub patched: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MorningCheckResult {
    /// Local calendar date `"YYYY-MM-DD"` when this check ran.
    pub run_date: String,
    /// Milliseconds since Unix epoch when this check finished.
    pub checked_at_ms: i64,
    /// Which harness ran (`"claude"` or `"antigravity"`).
    pub harness: String,
    /// Short one-line headline.
    pub headline: String,
    /// Concise summary to help decide whether to upgrade Node.js.
    pub summary: String,
    /// Latest Node.js versions per active release line.
    pub latest_releases: Vec<String>,
    /// Recent Node.js core advisories.
    pub advisories: Vec<NodeAdvisoryItem>,
    /// Error message when a run fails; `None` on success.
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MorningCheckState {
    pub config: MorningCheckConfig,
    pub last_result: Option<MorningCheckResult>,
}

#[derive(Debug, Clone)]
struct RawAdvisory {
    id: u64,
    cve: String,
    severity: String,
    description: String,
    vulnerable: String,
    patched: String,
}

#[derive(Debug, Deserialize)]
struct AgentSummaryJson {
    #[serde(default)]
    headline: String,
    #[serde(default)]
    summary: String,
    #[serde(default)]
    advisories: Vec<NodeAdvisoryItem>,
}

pub fn load_state(store: &SqliteStore) -> Result<MorningCheckState, String> {
    let raw = store.get_app_data(STORAGE_KEY).map_err(|e| e.to_string())?;
    let Some(raw) = raw else {
        return Ok(MorningCheckState::default());
    };
    let mut state: MorningCheckState = serde_json::from_str(&raw).unwrap_or_default();
    state.config = normalize_config(state.config);
    Ok(state)
}

pub fn save_config(
    store: &SqliteStore,
    config: MorningCheckConfig,
) -> Result<MorningCheckState, String> {
    let mut state = load_state(store)?;
    state.config = normalize_config(config);
    persist_state(store, &state)?;
    Ok(state)
}

fn persist_state(store: &SqliteStore, state: &MorningCheckState) -> Result<(), String> {
    let json = serde_json::to_string(state).map_err(|e| e.to_string())?;
    store
        .set_app_data(STORAGE_KEY, &json)
        .map_err(|e| e.to_string())
}

fn normalize_config(mut config: MorningCheckConfig) -> MorningCheckConfig {
    if config.harness != "claude" && config.harness != "antigravity" {
        config.harness = "claude".into();
    }
    if !is_valid_hhmm(&config.time) {
        config.time = "08:00".into();
    }
    config
}

fn is_valid_hhmm(s: &str) -> bool {
    let Some((hh, mm)) = s.split_once(':') else {
        return false;
    };
    if hh.len() != 2 || mm.len() != 2 {
        return false;
    }
    matches!((hh.parse::<u8>(), mm.parse::<u8>()), (Ok(h), Ok(m)) if h < 24 && m < 60)
}

pub async fn run_now(store: SqliteStore) -> Result<MorningCheckState, String> {
    if RUNNING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("Morning check is already running".into());
    }
    let _guard = RunGuard;

    let mut state = load_state(&store)?;
    let harness = state.config.harness.clone();
    let now = Local::now();
    let run_date = now.format("%Y-%m-%d").to_string();
    let checked_at_ms = now.timestamp_millis();

    let fetched = match fetch_node_security_data().await {
        Ok(data) => data,
        Err(err) => {
            state.last_result = Some(MorningCheckResult {
                run_date,
                checked_at_ms,
                harness,
                headline: "Could not fetch Node.js security feed".into(),
                summary: String::new(),
                latest_releases: vec![],
                advisories: vec![],
                error: Some(err),
            });
            persist_state(&store, &state)?;
            return Ok(state);
        }
    };

    let (latest_releases, raw_advisories) = fetched;
    let prompt = build_prompt(&latest_releases, &raw_advisories);
    let harness_for_task = harness.clone();

    let agent_reply = tokio::task::spawn_blocking(move || {
        let rt = runtime_for(&harness_for_task).map_err(|e| e.to_string())?;
        if !rt.is_available() {
            return Err(format!(
                "{harness_for_task} CLI is not installed or not on PATH"
            ));
        }
        let work_dir = std::env::temp_dir();
        let system = "You are a concise security briefing assistant for a software developer. \
            Summarize the latest Node.js core security advisories accurately using ONLY the provided data. \
            Return strictly valid JSON with keys: headline (string, max 90 chars), summary (string, 2-3 plain sentences advising whether to upgrade and to which versions), \
            and advisories (array of up to 5 objects with keys: cve, severity, title, affected, patched).";
        rt.complete(system, &prompt, None, &work_dir, AGENT_TIMEOUT)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("Morning check task failed: {e}"))?;

    let result = match agent_reply {
        Ok(reply) => build_success_result(
            run_date,
            checked_at_ms,
            harness,
            latest_releases,
            &raw_advisories,
            &reply,
        ),
        Err(err) => MorningCheckResult {
            run_date,
            checked_at_ms,
            harness,
            headline: "Agent check failed".into(),
            summary: String::new(),
            latest_releases,
            advisories: raw_to_items(&raw_advisories),
            error: Some(err),
        },
    };

    state.last_result = Some(result);
    persist_state(&store, &state)?;
    Ok(state)
}

async fn fetch_node_security_data() -> Result<(Vec<String>, Vec<RawAdvisory>), String> {
    let client = reqwest::Client::builder()
        .timeout(FETCH_TIMEOUT)
        .user_agent("panguyuban-desktop/0.2")
        .build()
        .map_err(|e| format!("HTTP client error: {e}"))?;

    let vuln_fut = client.get(VULN_INDEX_URL).send();
    let dist_fut = client.get(NODE_DIST_URL).send();
    let (vuln_res, dist_res) = tokio::join!(vuln_fut, dist_fut);

    let vuln_text = vuln_res
        .map_err(|e| format!("Could not reach Node.js vulnerability index: {e}"))?
        .error_for_status()
        .map_err(|e| format!("Node.js vulnerability index returned an error: {e}"))?
        .text()
        .await
        .map_err(|e| format!("Could not read Node.js vulnerability index: {e}"))?;

    let advisories = parse_vuln_index(&vuln_text, MAX_ADVISORIES_IN_PROMPT)?;

    // Release index is helpful context; if it fails, keep going with the advisories.
    let latest_releases = match dist_res {
        Ok(resp) if resp.status().is_success() => match resp.text().await {
            Ok(text) => parse_latest_releases(&text),
            Err(_) => vec![],
        },
        _ => vec![],
    };

    Ok((latest_releases, advisories))
}

fn parse_vuln_index(raw: &str, limit: usize) -> Result<Vec<RawAdvisory>, String> {
    let root: Value = serde_json::from_str(raw)
        .map_err(|e| format!("Could not parse Node.js vulnerability index: {e}"))?;
    let map = root
        .as_object()
        .ok_or_else(|| "Unexpected vulnerability index format".to_string())?;

    let mut entries: Vec<RawAdvisory> = map
        .iter()
        .filter_map(|(k, v)| {
            let id = k.parse::<u64>().ok()?;
            let cve_list = v
                .get("cve")
                .and_then(|c| c.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|s| s.as_str())
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .unwrap_or_default();
            let cve = if cve_list.trim().is_empty() {
                format!("Node #{id}")
            } else {
                cve_list
            };
            let description = v
                .get("description")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let overview = v
                .get("overview")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let combined_desc = if description.is_empty() {
                overview
            } else {
                description
            };
            let severity = v
                .get("severity")
                .and_then(|s| s.as_str())
                .map(|s| s.trim().to_lowercase())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "unknown".into());
            let vulnerable = v
                .get("vulnerable")
                .and_then(|s| s.as_str())
                .unwrap_or("unknown")
                .trim()
                .to_string();
            let patched = v
                .get("patched")
                .and_then(|s| s.as_str())
                .unwrap_or("unknown")
                .trim()
                .to_string();

            Some(RawAdvisory {
                id,
                cve,
                severity,
                description: combined_desc,
                vulnerable,
                patched,
            })
        })
        .collect();

    entries.sort_by(|a, b| b.id.cmp(&a.id));
    entries.truncate(limit);
    Ok(entries)
}

fn parse_latest_releases(raw: &str) -> Vec<String> {
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(raw) else {
        return vec![];
    };
    let mut seen_majors = HashSet::new();
    let mut by_major: BTreeMap<u32, String> = BTreeMap::new();

    for item in items.iter().take(120) {
        let Some(ver) = item.get("version").and_then(|v| v.as_str()) else {
            continue;
        };
        let major_str = ver.trim_start_matches('v').split('.').next().unwrap_or("");
        let Ok(major) = major_str.parse::<u32>() else {
            continue;
        };
        if !seen_majors.insert(major) {
            continue;
        }
        let date = item.get("date").and_then(|d| d.as_str()).unwrap_or("");
        let lts = item
            .get("lts")
            .and_then(|l| l.as_str())
            .map(|name| format!(" LTS ({name})"))
            .unwrap_or_default();
        let sec = if item.get("security").and_then(|s| s.as_bool()).unwrap_or(false) {
            " [security release]"
        } else {
            ""
        };
        by_major.insert(major, format!("{ver}{lts} ({date}){sec}"));
        if by_major.len() >= 4 {
            break;
        }
    }

    by_major.into_iter().rev().map(|(_, label)| label).collect()
}

fn build_prompt(latest_releases: &[String], advisories: &[RawAdvisory]) -> String {
    let mut out = String::from("Latest Node.js releases:\n");
    if latest_releases.is_empty() {
        out.push_str("(release list unavailable)\n");
    } else {
        for r in latest_releases {
            out.push_str("- ");
            out.push_str(r);
            out.push('\n');
        }
    }
    out.push_str("\nMost recent Node.js core security advisories (newest first):\n");
    for a in advisories {
        out.push_str(&format!(
            "- [id={}] {} | severity={} | affected={} | patched={} | {}\n",
            a.id, a.cve, a.severity, a.vulnerable, a.patched, a.description
        ));
    }
    out.push_str(
        "\nReturn ONLY a JSON object with keys: headline, summary, advisories (up to 5 newest items, each with cve, severity, title, affected, patched).",
    );
    out
}

fn build_success_result(
    run_date: String,
    checked_at_ms: i64,
    harness: String,
    latest_releases: Vec<String>,
    raw_advisories: &[RawAdvisory],
    reply: &str,
) -> MorningCheckResult {
    if let Some(parsed) = parse_agent_json(reply) {
        let advisories = if parsed.advisories.is_empty() {
            raw_to_items(raw_advisories)
        } else {
            parsed.advisories.into_iter().take(5).collect()
        };
        let headline = if parsed.headline.trim().is_empty() {
            format!("{} recent Node.js advisories", advisories.len())
        } else {
            parsed.headline.trim().to_string()
        };
        let summary = parsed.summary.trim().to_string();
        return MorningCheckResult {
            run_date,
            checked_at_ms,
            harness,
            headline,
            summary,
            latest_releases,
            advisories,
            error: None,
        };
    }

    // Fallback when the agent returns prose instead of JSON.
    let cleaned = reply.trim().to_string();
    let advisories = raw_to_items(raw_advisories);
    MorningCheckResult {
        run_date,
        checked_at_ms,
        harness,
        headline: format!("{} recent Node.js advisories", advisories.len()),
        summary: cleaned,
        latest_releases,
        advisories,
        error: None,
    }
}

fn raw_to_items(raw: &[RawAdvisory]) -> Vec<NodeAdvisoryItem> {
    raw.iter()
        .take(5)
        .map(|a| NodeAdvisoryItem {
            cve: a.cve.clone(),
            severity: a.severity.clone(),
            title: if a.description.chars().count() > 90 {
                let truncated: String = a.description.chars().take(89).collect();
                format!("{truncated}…")
            } else {
                a.description.clone()
            },
            affected: a.vulnerable.clone(),
            patched: a.patched.clone(),
        })
        .collect()
}

fn parse_agent_json(reply: &str) -> Option<AgentSummaryJson> {
    let trimmed = reply.trim();
    if let Ok(parsed) = serde_json::from_str::<AgentSummaryJson>(trimmed) {
        return Some(parsed);
    }
    // Strip ```json ... ``` or locate outermost { ... }.
    let start = trimmed.find('{')?;
    let end = trimmed.rfind('}')?;
    if end <= start {
        return None;
    }
    serde_json::from_str::<AgentSummaryJson>(&trimmed[start..=end]).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_invalid_config_fields() {
        let cfg = normalize_config(MorningCheckConfig {
            enabled: true,
            harness: "unknown".into(),
            time: "25:99".into(),
        });
        assert_eq!(cfg.harness, "claude");
        assert_eq!(cfg.time, "08:00");

        let ok = normalize_config(MorningCheckConfig {
            enabled: false,
            harness: "antigravity".into(),
            time: "07:30".into(),
        });
        assert_eq!(ok.harness, "antigravity");
        assert_eq!(ok.time, "07:30");
        assert!(!ok.enabled);
    }

    #[test]
    fn parses_and_sorts_vuln_index_newest_first() {
        let sample = r#"{
            "10": { "cve": ["CVE-2024-0010"], "vulnerable": "20.x", "patched": "^20.11.0", "description": "Older issue", "severity": "medium" },
            "150": { "cve": ["CVE-2025-9999"], "vulnerable": "22.x", "patched": "^22.14.0", "description": "Newest issue", "severity": "high" }
        }"#;
        let items = parse_vuln_index(sample, 5).unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].id, 150);
        assert_eq!(items[0].cve, "CVE-2025-9999");
        assert_eq!(items[1].id, 10);
    }

    #[test]
    fn parses_latest_releases_by_major_line() {
        let sample = r#"[
            {"version":"v24.1.0","date":"2026-05-01","lts":false,"security":true},
            {"version":"v24.0.0","date":"2026-04-20","lts":false,"security":false},
            {"version":"v22.15.0","date":"2026-04-28","lts":"Jod","security":true}
        ]"#;
        let releases = parse_latest_releases(sample);
        assert_eq!(releases.len(), 2);
        assert!(releases[0].contains("v24.1.0"));
        assert!(releases[0].contains("[security release]"));
        assert!(releases[1].contains("v22.15.0 LTS (Jod)"));
    }

    #[test]
    fn parses_agent_json_inside_markdown_fences() {
        let reply = "```json\n{\"headline\":\"Update Node 22\",\"summary\":\"Patch available.\",\"advisories\":[]}\n```";
        let parsed = parse_agent_json(reply).unwrap();
        assert_eq!(parsed.headline, "Update Node 22");
        assert_eq!(parsed.summary, "Patch available.");
    }

    #[test]
    fn persists_config_in_sqlite_store() {
        let store = SqliteStore::open_in_memory().unwrap();
        let initial = load_state(&store).unwrap();
        assert_eq!(initial.config, MorningCheckConfig::default());

        let updated = save_config(
            &store,
            MorningCheckConfig {
                enabled: true,
                harness: "antigravity".into(),
                time: "09:15".into(),
            },
        )
        .unwrap();
        assert_eq!(updated.config.harness, "antigravity");
        assert_eq!(updated.config.time, "09:15");
    }
}
