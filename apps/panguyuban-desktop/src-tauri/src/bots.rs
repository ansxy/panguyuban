//! Custom specialist bots: persisted in SQLite `app_data`, scoped to selected
//! skills/plugins/MCPs, runnable as fresh `claude` or `agy` sessions, and
//! scheduled on an in-process backend cron loop tied to Panguyuban's lifecycle.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use chrono::{Datelike, Local, NaiveDateTime, Timelike};
use panguyuban_core::storage::SqliteStore;
use serde::{Deserialize, Serialize};
use serde_json::Value;

const BOTS_STORAGE_KEY: &str = "bots";
const RUNS_STORAGE_KEY: &str = "bot_runs";
const MAX_RUNS: usize = 50;
const MAX_OUTPUT_BYTES: usize = 64 * 1024;
static STORAGE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BotAssignedAgent {
    /// `"roster"` or `"bot"`.
    pub kind: String,
    pub id: String,
    /// `"handoff"` or `"delegate"`.
    pub mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BotSchedule {
    pub enabled: bool,
    pub cron: String,
}

impl Default for BotSchedule {
    fn default() -> Self {
        Self {
            enabled: false,
            cron: "0 9 * * 1-5".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BotConfig {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub specialty_prompt: String,
    #[serde(default)]
    pub task_prompt: String,
    /// `"claude"` or `"antigravity"`.
    pub harness: String,
    #[serde(default)]
    pub model: Option<String>,
    /// `"read_only"` | `"auto"` | `"bypass"`.
    #[serde(default = "default_permission_mode")]
    pub permission_mode: String,
    #[serde(default = "default_cwd")]
    pub cwd: String,
    #[serde(default)]
    pub skills: Vec<String>,
    #[serde(default)]
    pub plugins: Vec<String>,
    #[serde(default)]
    pub mcps: Vec<String>,
    #[serde(default)]
    pub assigned_agent: Option<BotAssignedAgent>,
    #[serde(default)]
    pub schedule: BotSchedule,
    #[serde(default = "default_timeout_secs")]
    pub timeout_secs: u64,
}

fn default_permission_mode() -> String {
    "auto".into()
}

fn default_cwd() -> String {
    "~".into()
}

fn default_timeout_secs() -> u64 {
    300
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BotRun {
    pub id: String,
    pub bot_id: String,
    #[serde(default)]
    pub target_label: Option<String>,
    /// `"manual"` | `"cron"` | `"handoff"`.
    pub trigger: String,
    pub harness: String,
    /// `"running"` | `"succeeded"` | `"failed"` | `"stopped"`.
    pub status: String,
    pub started_at_ms: i64,
    #[serde(default)]
    pub finished_at_ms: Option<i64>,
    #[serde(default)]
    pub output: String,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub handoff_run_id: Option<String>,
}

fn normalize_bot(mut bot: BotConfig) -> BotConfig {
    bot.id = bot.id.trim().to_string();
    bot.name = bot.name.trim().to_string();
    if bot.name.is_empty() {
        bot.name = "Untitled bot".into();
    }
    if bot.harness != "claude" && bot.harness != "antigravity" {
        bot.harness = "claude".into();
    }
    if !matches!(bot.permission_mode.as_str(), "read_only" | "auto" | "bypass") {
        bot.permission_mode = "auto".into();
    }
    if bot.cwd.trim().is_empty() {
        bot.cwd = "~".into();
    }
    bot.model = bot
        .model
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty());
    bot.timeout_secs = bot.timeout_secs.clamp(30, 1800);
    if let Some(ref mut assigned) = bot.assigned_agent {
        if assigned.kind != "roster" && assigned.kind != "bot" {
            assigned.kind = "bot".into();
        }
        if assigned.mode != "handoff" && assigned.mode != "delegate" {
            assigned.mode = "handoff".into();
        }
        if assigned.id.trim().is_empty() || (assigned.kind == "bot" && assigned.id == bot.id) {
            bot.assigned_agent = None;
        }
    }
    bot
}

fn truncate_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

pub fn load_bots(store: &SqliteStore) -> Result<Vec<BotConfig>, String> {
    let raw = store.get_app_data(BOTS_STORAGE_KEY).map_err(|e| e.to_string())?;
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    let bots: Vec<BotConfig> = serde_json::from_str(&raw).unwrap_or_default();
    Ok(bots.into_iter().map(normalize_bot).collect())
}

fn persist_bots(store: &SqliteStore, bots: &[BotConfig]) -> Result<(), String> {
    let json = serde_json::to_string(bots).map_err(|e| e.to_string())?;
    store.set_app_data(BOTS_STORAGE_KEY, &json).map_err(|e| e.to_string())
}

pub fn save_bot(store: &SqliteStore, bot: BotConfig) -> Result<Vec<BotConfig>, String> {
    let mut bot = normalize_bot(bot);
    if bot.id.is_empty() {
        bot.id = format!("bot-{}", chrono::Utc::now().timestamp_millis());
    }
    if bot.schedule.enabled {
        cron_matches(
            &bot.schedule.cron,
            &chrono::Local::now().naive_local(),
        )?;
    }
    let _guard = STORAGE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut bots = load_bots(store)?;
    if let Some(existing) = bots.iter_mut().find(|b| b.id == bot.id) {
        *existing = bot;
    } else {
        bots.push(bot);
    }
    persist_bots(store, &bots)?;
    Ok(bots)
}

pub fn delete_bot(store: &SqliteStore, id: &str) -> Result<Vec<BotConfig>, String> {
    let _guard = STORAGE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut bots = load_bots(store)?;
    bots.retain(|b| b.id != id);
    persist_bots(store, &bots)?;
    Ok(bots)
}

pub fn load_runs(store: &SqliteStore) -> Result<Vec<BotRun>, String> {
    let raw = store.get_app_data(RUNS_STORAGE_KEY).map_err(|e| e.to_string())?;
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    let mut runs: Vec<BotRun> = serde_json::from_str(&raw).unwrap_or_default();
    runs.sort_by(|a, b| b.started_at_ms.cmp(&a.started_at_ms));
    Ok(runs)
}

fn persist_runs(store: &SqliteStore, runs: &[BotRun]) -> Result<(), String> {
    let json = serde_json::to_string(runs).map_err(|e| e.to_string())?;
    store.set_app_data(RUNS_STORAGE_KEY, &json).map_err(|e| e.to_string())
}

pub fn append_or_update_run(store: &SqliteStore, mut run: BotRun) -> Result<Vec<BotRun>, String> {
    run.output = truncate_utf8(&run.output, MAX_OUTPUT_BYTES);
    let _guard = STORAGE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut runs = load_runs(store)?;
    if let Some(existing) = runs.iter_mut().find(|r| r.id == run.id) {
        *existing = run;
    } else {
        runs.push(run);
    }
    runs.sort_by(|a, b| b.started_at_ms.cmp(&a.started_at_ms));
    runs.truncate(MAX_RUNS);
    persist_runs(store, &runs)?;
    Ok(runs)
}

pub fn reconcile_stale_runs(store: &SqliteStore) -> Result<(), String> {
    let _guard = STORAGE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut runs = load_runs(store)?;
    let mut changed = false;
    let now = chrono::Utc::now().timestamp_millis();
    for r in &mut runs {
        if r.status == "running" {
            r.status = "failed".into();
            r.finished_at_ms = Some(now);
            r.error = Some("Run interrupted when Panguyuban exited".into());
            changed = true;
        }
    }
    if changed {
        persist_runs(store, &runs)?;
    }
    Ok(())
}

fn parse_cron_part(part: &str, min: u32, max: u32, is_dow: bool) -> Result<Vec<u32>, String> {
    let norm = |v: u32| if is_dow && v == 7 { 0 } else { v };
    let parse_num = |s: &str| -> Result<u32, String> {
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
            return Err(format!("Invalid cron number: {s}"));
        }
        let v: u32 = s.parse().map_err(|_| format!("Invalid cron number: {s}"))?;
        let upper = if is_dow { 7 } else { max };
        if v < min || v > upper {
            return Err(format!("Cron value {v} out of range {min}..={upper}"));
        }
        Ok(v)
    };

    let (base, step) = match part.split_once('/') {
        Some((b, s)) => {
            if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
                return Err(format!("Invalid cron step: {s}"));
            }
            let st: u32 = s.parse().map_err(|_| format!("Invalid cron step: {s}"))?;
            if st == 0 || st > max {
                return Err(format!("Cron step {st} out of range 1..={max}"));
            }
            (b, Some(st))
        }
        None => (part, None),
    };

    let (start, end) = if base == "*" {
        (min, max)
    } else if let Some((a, b)) = base.split_once('-') {
        let a = parse_num(a)?;
        let b = parse_num(b)?;
        if a > b {
            return Err(format!("Invalid cron range: {base}"));
        }
        (a, b)
    } else {
        let v = parse_num(base)?;
        if step.is_some() {
            (v, max)
        } else {
            return Ok(vec![norm(v)]);
        }
    };

    let step = step.unwrap_or(1);
    let mut out = Vec::new();
    let mut cur = start;
    while cur <= end {
        out.push(norm(cur));
        let Some(next) = cur.checked_add(step) else { break };
        cur = next;
    }
    Ok(out)
}

fn field_matches(field: &str, value: u32, min: u32, max: u32, is_dow: bool) -> Result<bool, String> {
    if field.is_empty() {
        return Err("Empty cron field".into());
    }
    let mut matched = false;
    for part in field.split(',') {
        let vals = parse_cron_part(part, min, max, is_dow)?;
        if vals.contains(&value) {
            matched = true;
        }
    }
    Ok(matched)
}

/// Evaluates a standard 5-field cron expression (`min hour dom month dow`) against local time.
pub fn cron_matches(expr: &str, dt: &NaiveDateTime) -> Result<bool, String> {
    let fields: Vec<&str> = expr.split_whitespace().collect();
    if fields.len() != 5 {
        return Err("Cron expression must have 5 fields (min hour day month weekday)".into());
    }
    let dow = dt.weekday().num_days_from_sunday();
    let m = field_matches(fields[0], dt.minute(), 0, 59, false)?;
    let h = field_matches(fields[1], dt.hour(), 0, 23, false)?;
    let dom = field_matches(fields[2], dt.day(), 1, 31, false)?;
    let mon = field_matches(fields[3], dt.month(), 1, 12, false)?;
    let w = field_matches(fields[4], dow, 0, 6, true)?;
    Ok(m && h && dom && mon && w)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityItem {
    pub name: String,
    pub source: String,
    pub path: String,
    pub harness: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredCapabilities {
    pub skills: Vec<CapabilityItem>,
    pub plugins: Vec<CapabilityItem>,
    pub mcps: Vec<CapabilityItem>,
}

fn scan_skill_dir(root: &Path, source: &str, harness: &str, out: &mut Vec<CapabilityItem>) {
    let Ok(entries) = fs::read_dir(root) else { return };
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let skill_md = dir.join("SKILL.md");
        if !skill_md.is_file() {
            continue;
        }
        let Some(name) = dir.file_name().and_then(|n| n.to_str()) else { continue };
        out.push(CapabilityItem {
            name: name.to_string(),
            source: source.to_string(),
            path: skill_md.to_string_lossy().into_owned(),
            harness: harness.to_string(),
        });
    }
}

fn scan_plugin_dir(root: &Path, source: &str, harness: &str, out: &mut Vec<CapabilityItem>) {
    let Ok(entries) = fs::read_dir(root) else { return };
    for entry in entries.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let Some(name) = dir.file_name().and_then(|n| n.to_str()) else { continue };
        if name.starts_with('.') {
            continue;
        }
        out.push(CapabilityItem {
            name: name.to_string(),
            source: source.to_string(),
            path: dir.to_string_lossy().into_owned(),
            harness: harness.to_string(),
        });
    }
}

fn read_mcp_servers(path: &Path) -> BTreeMap<String, Value> {
    let Ok(raw) = fs::read_to_string(path) else { return BTreeMap::new() };
    let Ok(v) = serde_json::from_str::<Value>(&raw) else { return BTreeMap::new() };
    let Some(obj) = v.get("mcpServers").and_then(Value::as_object) else {
        return BTreeMap::new();
    };
    obj.iter().map(|(k, v)| (k.clone(), v.clone())).collect()
}

fn dedupe_and_sort(items: &mut Vec<CapabilityItem>) {
    items.sort_by(|a, b| a.name.cmp(&b.name).then(a.harness.cmp(&b.harness)));
    let mut seen = HashSet::new();
    items.retain(|i| seen.insert((i.name.clone(), i.harness.clone())));
}

pub fn discover_capabilities_in(home: &Path) -> DiscoveredCapabilities {
    let mut skills = Vec::new();
    scan_skill_dir(&home.join(".claude/skills"), "~/.claude/skills", "claude", &mut skills);
    scan_skill_dir(&home.join(".agents/skills"), "~/.agents/skills", "both", &mut skills);
    scan_skill_dir(&home.join(".gemini/config/skills"), "~/.gemini/config/skills", "antigravity", &mut skills);
    scan_skill_dir(
        &home.join(".gemini/antigravity-cli/builtin/skills"),
        "~/.gemini/antigravity-cli/builtin/skills",
        "antigravity",
        &mut skills,
    );
    dedupe_and_sort(&mut skills);

    let mut plugins = Vec::new();
    scan_plugin_dir(&home.join(".claude/plugins"), "~/.claude/plugins", "claude", &mut plugins);
    scan_plugin_dir(&home.join(".gemini/config/plugins"), "~/.gemini/config/plugins", "antigravity", &mut plugins);
    dedupe_and_sort(&mut plugins);

    let mut mcps = Vec::new();
    let mcp_sources = [
        (home.join(".claude.json"), "~/.claude.json", "claude"),
        (home.join(".claude/settings.json"), "~/.claude/settings.json", "claude"),
        (home.join(".gemini/settings.json"), "~/.gemini/settings.json", "antigravity"),
        (home.join(".gemini/config/mcp_config.json"), "~/.gemini/config/mcp_config.json", "antigravity"),
    ];
    for (path, source, harness) in mcp_sources {
        for name in read_mcp_servers(&path).into_keys() {
            mcps.push(CapabilityItem {
                name,
                source: source.to_string(),
                path: path.to_string_lossy().into_owned(),
                harness: harness.to_string(),
            });
        }
    }
    dedupe_and_sort(&mut mcps);

    DiscoveredCapabilities { skills, plugins, mcps }
}

pub fn discover_capabilities() -> DiscoveredCapabilities {
    dirs::home_dir()
        .map(|h| discover_capabilities_in(&h))
        .unwrap_or_default()
}

pub fn filtered_mcp_config_json(home: &Path, selected: &[String]) -> Option<String> {
    if selected.is_empty() {
        return None;
    }
    let want: HashSet<&str> = selected.iter().map(String::as_str).collect();
    let mut merged = serde_json::Map::new();
    for path in [
        home.join(".claude.json"),
        home.join(".claude/settings.json"),
        home.join(".gemini/settings.json"),
        home.join(".gemini/config/mcp_config.json"),
    ] {
        for (name, cfg) in read_mcp_servers(&path) {
            if want.contains(name.as_str()) {
                merged.entry(name).or_insert(cfg);
            }
        }
    }
    if merged.is_empty() {
        return None;
    }
    serde_json::to_string(&serde_json::json!({ "mcpServers": merged })).ok()
}

const MAX_HANDOFF_DEPTH: u8 = 3;

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RosterEntry {
    pub slug: String,
    #[serde(default)]
    pub trigger: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub tools: String,
    #[serde(default)]
    pub prompt: String,
}

#[derive(Debug, Clone)]
pub struct CliInvocation {
    pub program: String,
    pub args: Vec<String>,
    pub stdin_prompt: Option<String>,
    pub temp_mcp_file: Option<PathBuf>,
}

pub fn next_handoff_target<'a>(
    bot: &'a BotConfig,
    depth: u8,
) -> Option<&'a BotAssignedAgent> {
    if depth >= MAX_HANDOFF_DEPTH {
        return None;
    }
    let assigned = bot.assigned_agent.as_ref()?;
    if assigned.mode != "handoff" || assigned.id.trim().is_empty() {
        return None;
    }
    if assigned.kind == "bot" && assigned.id == bot.id {
        return None;
    }
    Some(assigned)
}

fn resolve_delegate_agent(
    bot: &BotConfig,
    roster: &[RosterEntry],
    bots: &[BotConfig],
) -> Option<(String, String, String)> {
    let assigned = bot.assigned_agent.as_ref()?;
    if assigned.mode != "delegate" {
        return None;
    }
    if assigned.kind == "roster" {
        let r = roster.iter().find(|r| r.slug == assigned.id)?;
        let desc = if r.trigger.trim().is_empty() {
            format!("Specialist agent {}", r.slug)
        } else {
            r.trigger.trim().to_string()
        };
        return Some((r.slug.clone(), desc, r.prompt.trim().to_string()));
    }
    let b = bots.iter().find(|b| b.id == assigned.id && b.id != bot.id)?;
    let slug: String = b
        .name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    let slug = if slug.is_empty() { b.id.clone() } else { slug };
    let desc = if b.description.trim().is_empty() {
        format!("Specialist bot {}", b.name)
    } else {
        b.description.trim().to_string()
    };
    Some((slug, desc, b.specialty_prompt.trim().to_string()))
}

fn assemble_system_instructions(
    bot: &BotConfig,
    roster: &[RosterEntry],
    bots: &[BotConfig],
) -> String {
    let mut parts = Vec::new();
    if !bot.specialty_prompt.trim().is_empty() {
        parts.push(bot.specialty_prompt.trim().to_string());
    }
    if !bot.skills.is_empty() {
        parts.push(format!(
            "Assigned skills (read and follow these when relevant): {}",
            bot.skills.join(", ")
        ));
    }
    if bot.harness == "antigravity" {
        if !bot.plugins.is_empty() {
            parts.push(format!(
                "Assigned plugins (use only these plugins): {}",
                bot.plugins.join(", ")
            ));
        }
        if !bot.mcps.is_empty() {
            parts.push(format!(
                "Assigned MCP servers (use only these MCP servers): {}",
                bot.mcps.join(", ")
            ));
        }
    }
    if let Some((slug, desc, prompt)) = resolve_delegate_agent(bot, roster, bots) {
        parts.push(format!(
            "Assigned collaborator agent `{slug}` ({desc}): delegate relevant subtasks to this specialist.\nSpecialist instructions:\n{prompt}"
        ));
    }
    parts.join("\n\n")
}

fn assemble_task_prompt(bot: &BotConfig, upstream_output: Option<&str>) -> String {
    let task = if bot.task_prompt.trim().is_empty() {
        format!("Run your scheduled check as {}.", bot.name)
    } else {
        bot.task_prompt.trim().to_string()
    };
    match upstream_output.filter(|s| !s.trim().is_empty()) {
        Some(prev) => format!("Handoff input from previous bot:\n\n{prev}\n\n---\n\n{task}"),
        None => task,
    }
}

fn write_temp_mcp_file(home: &Path, selected: &[String], tag: &str) -> Option<PathBuf> {
    let json = filtered_mcp_config_json(home, selected)?;
    let path = std::env::temp_dir().join(format!(
        "panguyuban-bot-mcp-{tag}-{}-{}.json",
        std::process::id(),
        chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
    ));
    fs::write(&path, json).ok()?;
    Some(path)
}

pub fn build_cli_invocation(
    bot: &BotConfig,
    home: &Path,
    roster: &[RosterEntry],
    bots: &[BotConfig],
    upstream_output: Option<&str>,
) -> CliInvocation {
    let system = assemble_system_instructions(bot, roster, bots);
    let task = assemble_task_prompt(bot, upstream_output);

    if bot.harness == "antigravity" {
        let mut args = Vec::new();
        let combined = if system.is_empty() {
            task
        } else {
            format!("{system}\n\n---\n\n{task}")
        };
        args.push("-p".into());
        args.push(combined);
        args.push("--output-format".into());
        args.push("json".into());
        match bot.permission_mode.as_str() {
            "read_only" => {
                args.push("--mode".into());
                args.push("plan".into());
            }
            "bypass" => {
                args.push("--dangerously-skip-permissions".into());
            }
            _ => {
                args.push("--mode".into());
                args.push("auto".into());
            }
        }
        if let Some(model) = bot.model.as_deref().filter(|m| !m.trim().is_empty()) {
            args.push("--model".into());
            args.push(model.to_string());
        }
        return CliInvocation {
            program: "agy".into(),
            args,
            stdin_prompt: None,
            temp_mcp_file: None,
        };
    }

    // Claude Code
    let mut args = vec![
        "-p".into(),
        "--output-format".into(),
        "json".into(),
        "--strict-mcp-config".into(),
    ];
    match bot.permission_mode.as_str() {
        "read_only" => {
            args.push("--allowedTools".into());
            args.push("Read,Grep,Glob".into());
        }
        "bypass" => {
            args.push("--dangerously-skip-permissions".into());
        }
        _ => {
            args.push("--permission-mode".into());
            args.push("acceptEdits".into());
        }
    }
    if !system.is_empty() {
        args.push("--append-system-prompt".into());
        args.push(system);
    }
    if let Some(model) = bot.model.as_deref().filter(|m| !m.trim().is_empty()) {
        args.push("--model".into());
        args.push(model.to_string());
    }
    let temp_mcp_file = write_temp_mcp_file(home, &bot.mcps, &bot.id);
    if let Some(ref p) = temp_mcp_file {
        args.push("--mcp-config".into());
        args.push(p.to_string_lossy().into_owned());
    }
    for plugin in &bot.plugins {
        if !plugin.trim().is_empty() {
            args.push("--plugin-dir".into());
            args.push(plugin.clone());
        }
    }
    if let Some((slug, desc, prompt)) = resolve_delegate_agent(bot, roster, bots) {
        let agents_json = serde_json::json!({
            slug: {
                "description": desc,
                "prompt": prompt,
            }
        })
        .to_string();
        args.push("--agents".into());
        args.push(agents_json);
    }

    CliInvocation {
        program: "claude".into(),
        args,
        stdin_prompt: Some(task),
        temp_mcp_file,
    }
}

fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

pub fn build_terminal_command(
    bot: &BotConfig,
    home: &Path,
    roster: &[RosterEntry],
    bots: &[BotConfig],
) -> String {
    let system = assemble_system_instructions(bot, roster, bots);
    let mut parts = Vec::new();
    if bot.harness == "antigravity" {
        parts.push("agy".to_string());
        if bot.permission_mode == "bypass" {
            parts.push("--dangerously-skip-permissions".into());
        }
        if let Some(model) = bot.model.as_deref().filter(|m| !m.trim().is_empty()) {
            parts.push("--model".into());
            parts.push(shell_quote(model));
        }
        if !system.is_empty() || !bot.task_prompt.trim().is_empty() {
            let prompt = match (system.is_empty(), bot.task_prompt.trim().is_empty()) {
                (false, false) => format!("{system}\n\n---\n\n{}", bot.task_prompt.trim()),
                (false, true) => system,
                (true, false) => bot.task_prompt.trim().to_string(),
                (true, true) => String::new(),
            };
            parts.push("-i".into());
            parts.push(shell_quote(&prompt));
        }
        return parts.join(" ");
    }

    parts.push("claude".to_string());
    parts.push("--strict-mcp-config".into());
    if bot.permission_mode == "bypass" {
        parts.push("--dangerously-skip-permissions".into());
    }
    if !system.is_empty() {
        parts.push("--append-system-prompt".into());
        parts.push(shell_quote(&system));
    }
    if let Some(model) = bot.model.as_deref().filter(|m| !m.trim().is_empty()) {
        parts.push("--model".into());
        parts.push(shell_quote(model));
    }
    if let Some(mcp_file) = write_temp_mcp_file(home, &bot.mcps, &format!("term-{}", bot.id)) {
        parts.push("--mcp-config".into());
        parts.push(shell_quote(&mcp_file.to_string_lossy()));
    }
    for plugin in &bot.plugins {
        if !plugin.trim().is_empty() {
            parts.push("--plugin-dir".into());
            parts.push(shell_quote(plugin));
        }
    }
    if let Some((slug, desc, prompt)) = resolve_delegate_agent(bot, roster, bots) {
        let agents_json = serde_json::json!({
            slug: { "description": desc, "prompt": prompt }
        })
        .to_string();
        parts.push("--agents".into());
        parts.push(shell_quote(&agents_json));
    }
    if !bot.task_prompt.trim().is_empty() {
        parts.push(shell_quote(bot.task_prompt.trim()));
    }
    parts.join(" ")
}

fn expand_cwd(cwd: &str, home: &Path) -> PathBuf {
    let trimmed = cwd.trim();
    if trimmed == "~" || trimmed.is_empty() {
        return home.to_path_buf();
    }
    if let Some(rest) = trimmed.strip_prefix("~/") {
        return home.join(rest);
    }
    PathBuf::from(trimmed)
}

pub fn load_roster_entries(store: &SqliteStore) -> Vec<RosterEntry> {
    let Ok(Some(raw)) = store.get_app_data("roster") else {
        return Vec::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn parse_cli_output(harness: &str, stdout: &str, stderr: &str, success: bool) -> Result<String, String> {
    let trimmed = stdout.trim();
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        if harness == "claude" {
            let is_err = v.get("is_error").and_then(Value::as_bool).unwrap_or(false);
            let res = v.get("result").and_then(Value::as_str).unwrap_or("");
            if is_err {
                return Err(res.to_string());
            }
            if !res.trim().is_empty() {
                return Ok(res.to_string());
            }
        } else {
            let res = v.get("response").and_then(Value::as_str).unwrap_or("");
            if !res.trim().is_empty() {
                return Ok(res.to_string());
            }
        }
    }
    if !success {
        let msg = if stderr.trim().is_empty() { trimmed } else { stderr.trim() };
        return Err(if msg.is_empty() { "Bot command failed".into() } else { msg.to_string() });
    }
    Ok(trimmed.to_string())
}

#[cfg(unix)]
fn kill_process_group(pid: i32, sig: i32) {
    unsafe {
        // Signal the entire process group (-pid) so MCP servers and shell children exit too.
        if libc::kill(-pid, sig) != 0 {
            libc::kill(pid, sig);
        }
    }
}

#[cfg(not(unix))]
fn kill_process_group(_pid: i32, _sig: i32) {}

#[derive(Clone, Copy, Debug)]
enum ActiveRun {
    Starting,
    Running(i32),
}

struct ActiveRunGuard {
    mgr: Arc<BotManager>,
    bot_id: String,
}

impl Drop for ActiveRunGuard {
    fn drop(&mut self) {
        self.mgr
            .active_runs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.bot_id);
        self.mgr
            .stopped_bots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.bot_id);
    }
}

#[derive(Default)]
pub struct BotManager {
    active_runs: Mutex<HashMap<String, ActiveRun>>,
    stopped_bots: Mutex<HashSet<String>>,
    last_fired_minute: Mutex<HashMap<String, String>>,
    shutdown: AtomicBool,
}

impl BotManager {
    pub fn is_running(&self, bot_id: &str) -> bool {
        self.active_runs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(bot_id)
    }

    fn try_reserve(self: &Arc<Self>, bot_id: &str) -> Option<ActiveRunGuard> {
        let mut map = self.active_runs.lock().unwrap_or_else(|e| e.into_inner());
        if map.contains_key(bot_id) {
            return None;
        }
        map.insert(bot_id.to_string(), ActiveRun::Starting);
        Some(ActiveRunGuard {
            mgr: self.clone(),
            bot_id: bot_id.to_string(),
        })
    }

    pub fn stop_bot(&self, bot_id: &str) -> Result<(), String> {
        let state = self
            .active_runs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(bot_id)
            .copied()
            .ok_or_else(|| "Bot is not currently running".to_string())?;
        self.stopped_bots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(bot_id.to_string());
        if let ActiveRun::Running(pid) = state {
            #[cfg(unix)]
            kill_process_group(pid, libc::SIGTERM);
        }
        Ok(())
    }

    pub fn stop_all(&self) {
        self.shutdown.store(true, Ordering::SeqCst);
        let pids: Vec<i32> = self
            .active_runs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .filter_map(|r| match *r {
                ActiveRun::Running(pid) => Some(pid),
                ActiveRun::Starting => None,
            })
            .collect();
        for pid in pids {
            #[cfg(unix)]
            kill_process_group(pid, libc::SIGTERM);
        }
    }

    pub fn run_bot(
        self: &Arc<Self>,
        store: SqliteStore,
        bot_id: String,
        trigger: &str,
        upstream_output: Option<String>,
        depth: u8,
    ) -> Result<BotRun, String> {
        let guard = self
            .try_reserve(&bot_id)
            .ok_or_else(|| "Bot is already running".to_string())?;
        let bots = load_bots(&store)?;
        let bot = bots
            .iter()
            .find(|b| b.id == bot_id)
            .cloned()
            .ok_or_else(|| format!("Bot '{bot_id}' not found"))?;
        let roster = load_roster_entries(&store);
        let home = dirs::home_dir().ok_or_else(|| "Could not find home directory".to_string())?;

        let run_id = format!("run-{}-{}", bot.id, chrono::Utc::now().timestamp_millis());
        let initial = BotRun {
            id: run_id.clone(),
            bot_id: bot.id.clone(),
            target_label: None,
            trigger: trigger.to_string(),
            harness: bot.harness.clone(),
            status: "running".into(),
            started_at_ms: chrono::Utc::now().timestamp_millis(),
            finished_at_ms: None,
            output: String::new(),
            error: None,
            handoff_run_id: None,
        };
        append_or_update_run(&store, initial.clone())?;

        let mgr = self.clone();
        let store_bg = store.clone();
        let bot_bg = bot.clone();
        let bots_bg = bots.clone();
        let roster_bg = roster.clone();
        let run_bg = initial.clone();

        std::thread::spawn(move || {
            let _active_guard = guard;
            let inv = build_cli_invocation(&bot_bg, &home, &roster_bg, &bots_bg, upstream_output.as_deref());
            let work_dir = expand_cwd(&bot_bg.cwd, &home);
            let res = mgr.execute_invocation(&bot_bg.id, &bot_bg.harness, &inv, &work_dir, bot_bg.timeout_secs);

            let was_stopped = mgr
                .stopped_bots
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains(&bot_bg.id);

            let mut finished = run_bg;
            finished.finished_at_ms = Some(chrono::Utc::now().timestamp_millis());
            match res {
                Ok(out) if !was_stopped => {
                    finished.status = "succeeded".into();
                    finished.output = out;
                }
                _ if was_stopped => {
                    finished.status = "stopped".into();
                    finished.error = Some("Stopped by user".into());
                }
                Err(err) => {
                    finished.status = "failed".into();
                    finished.error = Some(err);
                }
                Ok(_) => {}
            }

            // Handoff chaining on success (Roster handoffs run under parent's active reservation)
            if finished.status == "succeeded" {
                if let Some(target) = next_handoff_target(&bot_bg, depth) {
                    if target.kind == "bot" {
                        if let Ok(next_run) = mgr.run_bot(
                            store_bg.clone(),
                            target.id.clone(),
                            "handoff",
                            Some(finished.output.clone()),
                            depth + 1,
                        ) {
                            finished.handoff_run_id = Some(next_run.id);
                        }
                    } else if target.kind == "roster" {
                        if let Some(r_entry) = roster_bg.iter().find(|r| r.slug == target.id) {
                            if let Ok(next_run) = mgr.run_roster_handoff(
                                &store_bg,
                                &bot_bg,
                                r_entry,
                                &home,
                                &finished.output,
                            ) {
                                finished.handoff_run_id = Some(next_run.id);
                            }
                        }
                    }
                }
            }

            let _ = append_or_update_run(&store_bg, finished);
        });

        Ok(initial)
    }

    fn run_roster_handoff(
        self: &Arc<Self>,
        store: &SqliteStore,
        parent: &BotConfig,
        roster_entry: &RosterEntry,
        home: &Path,
        upstream_output: &str,
    ) -> Result<BotRun, String> {
        let mapped_model = match (parent.harness.as_str(), roster_entry.model.as_str()) {
            ("claude", "fast") => Some("haiku".into()),
            ("claude", "standard") => Some("sonnet".into()),
            ("claude", "pro") => Some("opus".into()),
            _ => None,
        };
        let synth = BotConfig {
            id: format!("roster-{}", roster_entry.slug),
            name: roster_entry.slug.clone(),
            description: roster_entry.trigger.clone(),
            specialty_prompt: roster_entry.prompt.clone(),
            task_prompt: "Review and act on the handoff output above according to your specialty.".into(),
            harness: parent.harness.clone(),
            model: mapped_model,
            permission_mode: if roster_entry.tools == "read_only" {
                "read_only".into()
            } else {
                parent.permission_mode.clone()
            },
            cwd: parent.cwd.clone(),
            skills: vec![],
            plugins: vec![],
            mcps: vec![],
            assigned_agent: None,
            schedule: BotSchedule::default(),
            timeout_secs: parent.timeout_secs,
        };
        let run_id = format!("run-roster-{}-{}", roster_entry.slug, chrono::Utc::now().timestamp_millis());
        let mut run = BotRun {
            id: run_id,
            bot_id: parent.id.clone(),
            target_label: Some(format!("roster:{}", roster_entry.slug)),
            trigger: "handoff".into(),
            harness: synth.harness.clone(),
            status: "running".into(),
            started_at_ms: chrono::Utc::now().timestamp_millis(),
            finished_at_ms: None,
            output: String::new(),
            error: None,
            handoff_run_id: None,
        };
        append_or_update_run(store, run.clone())?;

        let inv = build_cli_invocation(&synth, home, &[], &[], Some(upstream_output));
        let work_dir = expand_cwd(&synth.cwd, home);
        // Track under parent.id so Stop works and concurrent runs cannot overlap.
        let res = self.execute_invocation(&parent.id, &synth.harness, &inv, &work_dir, synth.timeout_secs);
        let was_stopped = self
            .stopped_bots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&parent.id);
        run.finished_at_ms = Some(chrono::Utc::now().timestamp_millis());
        match res {
            Ok(out) if !was_stopped => {
                run.status = "succeeded".into();
                run.output = out;
            }
            _ if was_stopped => {
                run.status = "stopped".into();
                run.error = Some("Stopped by user".into());
            }
            Err(err) => {
                run.status = "failed".into();
                run.error = Some(err);
            }
            Ok(_) => {}
        }
        append_or_update_run(store, run.clone())?;
        Ok(run)
    }

    fn execute_invocation(
        &self,
        track_id: &str,
        harness: &str,
        inv: &CliInvocation,
        work_dir: &Path,
        timeout_secs: u64,
    ) -> Result<String, String> {
        if self
            .stopped_bots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(track_id)
        {
            if let Some(ref p) = inv.temp_mcp_file {
                fs::remove_file(p).ok();
            }
            return Err("Stopped by user".into());
        }
        let bin = crate::runtime::find_binary(&inv.program)
            .unwrap_or_else(|| PathBuf::from(&inv.program));
        let mut cmd = Command::new(bin);
        cmd.args(&inv.args)
            .current_dir(work_dir)
            .env("PATH", crate::runtime::joined_path_env())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        if inv.stdin_prompt.is_some() {
            cmd.stdin(Stdio::piped());
        } else {
            cmd.stdin(Stdio::null());
        }

        let mut child = cmd.spawn().map_err(|e| {
            if let Some(ref p) = inv.temp_mcp_file {
                fs::remove_file(p).ok();
            }
            format!("Could not launch {}: {e}", inv.program)
        })?;
        let pid = child.id() as i32;
        self.active_runs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(track_id.to_string(), ActiveRun::Running(pid));

        if self
            .stopped_bots
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(track_id)
        {
            #[cfg(unix)]
            kill_process_group(pid, libc::SIGTERM);
        }

        // Drain stdout/stderr and write stdin on separate threads so >64KB output never deadlocks.
        let stdin_writer = match (inv.stdin_prompt.clone(), child.stdin.take()) {
            (Some(prompt), Some(mut stdin)) => Some(std::thread::spawn(move || {
                let _ = stdin.write_all(prompt.as_bytes());
            })),
            _ => None,
        };
        let stdout_reader = child.stdout.take().map(|mut pipe| {
            std::thread::spawn(move || {
                let mut buf = Vec::new();
                let _ = pipe.read_to_end(&mut buf);
                buf
            })
        });
        let stderr_reader = child.stderr.take().map(|mut pipe| {
            std::thread::spawn(move || {
                let mut buf = Vec::new();
                let _ = pipe.read_to_end(&mut buf);
                buf
            })
        });

        let deadline = Instant::now() + Duration::from_secs(timeout_secs);
        let mut timed_out = false;
        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break Ok(st),
                Ok(None) => {
                    if Instant::now() >= deadline || self.shutdown.load(Ordering::SeqCst) {
                        #[cfg(unix)]
                        kill_process_group(pid, libc::SIGKILL);
                        let _ = child.kill();
                        timed_out = true;
                        break child.wait();
                    }
                    std::thread::sleep(Duration::from_millis(150));
                }
                Err(e) => break Err(e),
            }
        };

        if let Some(h) = stdin_writer {
            let _ = h.join();
        }
        let stdout_bytes = stdout_reader.and_then(|h| h.join().ok()).unwrap_or_default();
        let stderr_bytes = stderr_reader.and_then(|h| h.join().ok()).unwrap_or_default();
        if let Some(ref p) = inv.temp_mcp_file {
            fs::remove_file(p).ok();
        }

        let status = status.map_err(|e| e.to_string())?;
        if timed_out {
            return Err(format!("Timed out after {timeout_secs}s"));
        }
        let stdout = String::from_utf8_lossy(&stdout_bytes);
        let stderr = String::from_utf8_lossy(&stderr_bytes);
        parse_cli_output(harness, &stdout, &stderr, status.success())
    }

    /// Background cron scheduler tied to Panguyuban's process lifecycle.
    pub fn start_scheduler(self: Arc<Self>, store: SqliteStore) {
        std::thread::spawn(move || {
            while !self.shutdown.load(Ordering::SeqCst) {
                let now = Local::now().naive_local();
                let minute_key = now.format("%Y-%m-%d %H:%M").to_string();
                if let Ok(bots) = load_bots(&store) {
                    for bot in bots {
                        if !bot.schedule.enabled || self.is_running(&bot.id) {
                            continue;
                        }
                        if cron_matches(&bot.schedule.cron, &now).unwrap_or(false) {
                            let already = self
                                .last_fired_minute
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .get(&bot.id)
                                .is_some_and(|m| m == &minute_key);
                            if !already {
                                self.last_fired_minute
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .insert(bot.id.clone(), minute_key.clone());
                                let _ = self.run_bot(store.clone(), bot.id, "cron", None, 0);
                            }
                        }
                    }
                }
                // Sleep in short slices so shutdown exits promptly.
                for _ in 0..30 {
                    if self.shutdown.load(Ordering::SeqCst) {
                        return;
                    }
                    std::thread::sleep(Duration::from_secs(1));
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;

    fn temp_store(_label: &str) -> SqliteStore {
        SqliteStore::open_in_memory().unwrap()
    }

    fn sample_bot(id: &str) -> BotConfig {
        BotConfig {
            id: id.into(),
            name: "PR Watch".into(),
            description: "Checks PRs".into(),
            specialty_prompt: "You are a reviewer.".into(),
            task_prompt: "Check open PRs.".into(),
            harness: "claude".into(),
            model: None,
            permission_mode: "auto".into(),
            cwd: "~".into(),
            skills: vec![],
            plugins: vec![],
            mcps: vec![],
            assigned_agent: None,
            schedule: BotSchedule::default(),
            timeout_secs: 300,
        }
    }

    #[test]
    fn cron_matches_wildcard_step_range_and_list() {
        // 2026-12-10 is a Thursday (weekday 4)
        let thu_0900 = NaiveDate::from_ymd_opt(2026, 12, 10).unwrap().and_hms_opt(9, 0, 0).unwrap();
        let thu_0915 = NaiveDate::from_ymd_opt(2026, 12, 10).unwrap().and_hms_opt(9, 15, 0).unwrap();
        let sun_0900 = NaiveDate::from_ymd_opt(2026, 12, 13).unwrap().and_hms_opt(9, 0, 0).unwrap();
        let thu_1830 = NaiveDate::from_ymd_opt(2026, 12, 10).unwrap().and_hms_opt(18, 30, 0).unwrap();

        assert!(cron_matches("*/15 * * * *", &thu_0900).unwrap());
        assert!(cron_matches("*/15 * * * *", &thu_0915).unwrap());
        assert!(cron_matches("0 9 * * 1-5", &thu_0900).unwrap());
        assert!(!cron_matches("0 9 * * 1-5", &sun_0900).unwrap());
        assert!(cron_matches("0 9 * * 0", &sun_0900).unwrap());
        assert!(cron_matches("0 9 * * 7", &sun_0900).unwrap());
        assert!(cron_matches("30 8,18 * * *", &thu_1830).unwrap());
        assert!(!cron_matches("30 8,18 * * *", &thu_0900).unwrap());

        assert!(cron_matches("", &thu_0900).is_err());
        assert!(cron_matches("* * *", &thu_0900).is_err());
        assert!(cron_matches("*/0 * * * *", &thu_0900).is_err());
        assert!(cron_matches("60 * * * *", &thu_0900).is_err());
    }

    #[test]
    fn persists_normalizes_and_deletes_bots_in_sqlite() {
        let store = temp_store("persist");
        let mut bot = sample_bot("b1");
        bot.harness = "invalid".into();
        bot.permission_mode = "yolo".into();
        bot.timeout_secs = 5;

        let saved = save_bot(&store, bot).unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].harness, "claude");
        assert_eq!(saved[0].permission_mode, "auto");
        assert_eq!(saved[0].timeout_secs, 30);

        let mut updated = saved[0].clone();
        updated.name = "Updated Bot".into();
        updated.harness = "antigravity".into();
        let after_update = save_bot(&store, updated).unwrap();
        assert_eq!(after_update.len(), 1);
        assert_eq!(after_update[0].name, "Updated Bot");
        assert_eq!(after_update[0].harness, "antigravity");

        let after_delete = delete_bot(&store, "b1").unwrap();
        assert!(after_delete.is_empty());
        assert!(load_bots(&store).unwrap().is_empty());
    }

    #[test]
    fn caps_run_history_and_reconciles_stale_running_entries() {
        let store = temp_store("runs");
        for i in 0..55 {
            append_or_update_run(
                &store,
                BotRun {
                    id: format!("r{i}"),
                    bot_id: "b1".into(),
                    target_label: None,
                    trigger: "manual".into(),
                    harness: "claude".into(),
                    status: if i == 54 { "running".into() } else { "succeeded".into() },
                    started_at_ms: i as i64 * 1000,
                    finished_at_ms: if i == 54 { None } else { Some(i as i64 * 1000 + 500) },
                    output: "ok".into(),
                    error: None,
                    handoff_run_id: None,
                },
            )
            .unwrap();
        }
        let runs = load_runs(&store).unwrap();
        assert_eq!(runs.len(), MAX_RUNS);
        assert_eq!(runs[0].id, "r54");

        reconcile_stale_runs(&store).unwrap();
        let after = load_runs(&store).unwrap();
        assert_eq!(after[0].status, "failed");
        assert!(after[0].error.as_deref().unwrap_or("").contains("interrupted"));
    }

    #[test]
    fn discovers_skills_plugins_and_mcps_from_temp_home() {
        let dir = std::env::temp_dir().join(format!(
            "pgy-bots-cap-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        fs::create_dir_all(dir.join(".claude/skills/foo")).unwrap();
        fs::write(dir.join(".claude/skills/foo/SKILL.md"), "# foo").unwrap();
        fs::create_dir_all(dir.join(".gemini/config/skills/bar")).unwrap();
        fs::write(dir.join(".gemini/config/skills/bar/SKILL.md"), "# bar").unwrap();
        fs::create_dir_all(dir.join(".claude/plugins/my-plug")).unwrap();
        fs::create_dir_all(dir.join(".gemini/config/plugins/superpowers")).unwrap();
        fs::write(
            dir.join(".claude.json"),
            r#"{"mcpServers":{"github":{"command":"npx"},"linear":{"command":"npx"}}}"#,
        )
        .unwrap();
        fs::write(
            dir.join(".gemini/settings.json"),
            r#"{"mcpServers":{"postgres":{"command":"pg-mcp"}}}"#,
        )
        .unwrap();

        let caps = discover_capabilities_in(&dir);
        let skill_names: Vec<&str> = caps.skills.iter().map(|s| s.name.as_str()).collect();
        let plugin_names: Vec<&str> = caps.plugins.iter().map(|p| p.name.as_str()).collect();
        let mcp_names: Vec<&str> = caps.mcps.iter().map(|m| m.name.as_str()).collect();
        assert_eq!(skill_names, vec!["bar", "foo"]);
        assert_eq!(plugin_names, vec!["my-plug", "superpowers"]);
        assert_eq!(mcp_names, vec!["github", "linear", "postgres"]);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn discovery_handles_missing_directories_gracefully() {
        let dir = std::env::temp_dir().join(format!(
            "pgy-bots-empty-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        let caps = discover_capabilities_in(&dir);
        assert!(caps.skills.is_empty());
        assert!(caps.plugins.is_empty());
        assert!(caps.mcps.is_empty());
    }

    #[test]
    fn filtered_mcp_config_includes_only_selected_servers() {
        let dir = std::env::temp_dir().join(format!(
            "pgy-bots-mcp-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join(".claude.json"),
            r#"{"mcpServers":{"github":{"command":"gh-mcp"},"linear":{"command":"lin-mcp"}}}"#,
        )
        .unwrap();

        assert_eq!(filtered_mcp_config_json(&dir, &[]), None);
        let json = filtered_mcp_config_json(&dir, &["github".into()]).unwrap();
        let v: Value = serde_json::from_str(&json).unwrap();
        assert!(v["mcpServers"]["github"].is_object());
        assert!(v["mcpServers"]["linear"].is_null());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn claude_invocation_respects_permission_mode_mcps_plugins_and_delegate() {
        let dir = std::env::temp_dir().join(format!(
            "pgy-bots-claude-inv-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        fs::create_dir_all(dir.join(".claude/plugins/my-plug")).unwrap();
        fs::write(
            dir.join(".claude.json"),
            r#"{"mcpServers":{"github":{"command":"gh-mcp"},"linear":{"command":"lin-mcp"}}}"#,
        )
        .unwrap();

        let mut ro = sample_bot("b1");
        ro.permission_mode = "read_only".into();
        let inv_ro = build_cli_invocation(&ro, &dir, &[], &[], None);
        assert!(inv_ro.args.contains(&"--allowedTools".to_string()));
        assert!(inv_ro.args.contains(&"Read,Grep,Glob".to_string()));
        assert!(inv_ro.args.contains(&"--strict-mcp-config".to_string()));
        assert!(!inv_ro.args.contains(&"--mcp-config".to_string()));

        let mut auto = sample_bot("b2");
        auto.permission_mode = "auto".into();
        auto.mcps = vec!["github".into()];
        auto.plugins = vec![dir.join(".claude/plugins/my-plug").to_string_lossy().into_owned()];
        auto.assigned_agent = Some(BotAssignedAgent {
            kind: "roster".into(),
            id: "qa-rev".into(),
            mode: "delegate".into(),
        });
        let roster = vec![RosterEntry {
            slug: "qa-rev".into(),
            trigger: "Checks regressions".into(),
            model: "fast".into(),
            tools: "read_only".into(),
            prompt: "Be strict on tests.".into(),
        }];
        let inv_auto = build_cli_invocation(&auto, &dir, &roster, &[], None);
        assert!(inv_auto.args.contains(&"--permission-mode".to_string()));
        assert!(inv_auto.args.contains(&"acceptEdits".to_string()));
        assert!(inv_auto.args.contains(&"--strict-mcp-config".to_string()));
        assert!(inv_auto.args.contains(&"--mcp-config".to_string()));
        assert!(inv_auto.args.contains(&"--plugin-dir".to_string()));
        assert!(inv_auto.args.contains(&"--agents".to_string()));
        if let Some(tmp) = &inv_auto.temp_mcp_file {
            let txt = fs::read_to_string(tmp).unwrap();
            assert!(txt.contains("github") && !txt.contains("linear"));
            fs::remove_file(tmp).ok();
        } else {
            panic!("expected temp_mcp_file");
        }

        let mut byp = sample_bot("b3");
        byp.permission_mode = "bypass".into();
        let inv_byp = build_cli_invocation(&byp, &dir, &[], &[], None);
        assert!(inv_byp.args.contains(&"--dangerously-skip-permissions".to_string()));

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn agy_invocation_respects_permission_mode_and_model() {
        let dir = std::env::temp_dir();
        let mut bot = sample_bot("a1");
        bot.harness = "antigravity".into();
        bot.model = Some("gemini-4-neon".into());

        bot.permission_mode = "read_only".into();
        let ro = build_cli_invocation(&bot, &dir, &[], &[], None);
        assert!(ro.args.contains(&"--mode".to_string()));
        assert!(ro.args.contains(&"plan".to_string()));
        assert!(ro.args.contains(&"--output-format".to_string()));
        assert!(ro.args.contains(&"json".to_string()));
        assert!(ro.args.contains(&"--model".to_string()));
        assert!(ro.args.contains(&"gemini-4-neon".to_string()));

        bot.permission_mode = "auto".into();
        let auto = build_cli_invocation(&bot, &dir, &[], &[], None);
        assert!(auto.args.contains(&"auto".to_string()));

        bot.permission_mode = "bypass".into();
        let byp = build_cli_invocation(&bot, &dir, &[], &[], None);
        assert!(byp.args.contains(&"--dangerously-skip-permissions".to_string()));
    }

    #[test]
    fn terminal_command_omits_print_flag_and_stays_interactive() {
        let dir = std::env::temp_dir();
        let mut bot = sample_bot("t1");
        bot.permission_mode = "auto".into();
        let cmd = build_terminal_command(&bot, &dir, &[], &[]);
        assert!(!cmd.contains(" -p "));
        assert!(!cmd.contains("--dangerously-skip-permissions"));

        bot.permission_mode = "bypass".into();
        let cmd_byp = build_terminal_command(&bot, &dir, &[], &[]);
        assert!(cmd_byp.contains("--dangerously-skip-permissions"));
    }

    #[test]
    fn handoff_rejects_self_loop_and_caps_depth() {
        let mut self_bot = sample_bot("b1");
        self_bot.assigned_agent = Some(BotAssignedAgent {
            kind: "bot".into(),
            id: "b1".into(),
            mode: "handoff".into(),
        });
        assert!(next_handoff_target(&self_bot, 0).is_none());

        let mut chain_bot = sample_bot("b1");
        chain_bot.assigned_agent = Some(BotAssignedAgent {
            kind: "bot".into(),
            id: "b2".into(),
            mode: "handoff".into(),
        });
        assert!(next_handoff_target(&chain_bot, 0).is_some());
        assert!(next_handoff_target(&chain_bot, 2).is_some());
        assert!(next_handoff_target(&chain_bot, MAX_HANDOFF_DEPTH).is_none());
    }

    #[test]
    fn cron_rejects_overflowing_step_values_and_non_digits() {
        let dt = NaiveDate::from_ymd_opt(2026, 12, 10).unwrap().and_hms_opt(9, 0, 0).unwrap();
        assert!(cron_matches("*/4294967295 * * * *", &dt).is_err());
        assert!(cron_matches("0 0 */4294967295 * *", &dt).is_err());
        assert!(cron_matches("+1 * * * *", &dt).is_err());
    }

    #[test]
    fn agy_instructions_include_mcps_plugins_and_terminal_includes_prompts() {
        let dir = std::env::temp_dir();
        let mut agy = sample_bot("a2");
        agy.harness = "antigravity".into();
        agy.mcps = vec!["github".into()];
        agy.plugins = vec!["superpowers".into()];
        agy.task_prompt = String::new();
        let inv = build_cli_invocation(&agy, &dir, &[], &[], None);
        assert!(inv.args[1].contains("github"));
        assert!(inv.args[1].contains("superpowers"));

        let term_agy = build_terminal_command(&agy, &dir, &[], &[]);
        assert!(term_agy.contains(" -i "));
        assert!(term_agy.contains("You are a reviewer."));

        let claude = sample_bot("c2");
        let term_claude = build_terminal_command(&claude, &dir, &[], &[]);
        assert!(term_claude.contains("Check open PRs."));
    }

    #[test]
    fn reserving_active_run_blocks_duplicate_concurrent_starts() {
        let mgr = Arc::new(BotManager::default());
        let g1 = mgr.try_reserve("b1");
        assert!(g1.is_some());
        assert!(mgr.try_reserve("b1").is_none());
        drop(g1);
        assert!(mgr.try_reserve("b1").is_some());
    }
}
