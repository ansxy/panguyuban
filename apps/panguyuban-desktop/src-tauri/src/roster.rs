//! Parked specialist agents ("Roster"), synced to each coding harness's native
//! progressive-disclosure directory so leaders only see a 1-line trigger while idle
//! and fresh subagents load the full personality on demand.

use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

const MANAGED_MARKER: &str = "<!-- panguyuban:roster:managed -->";

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RosterSpec {
    pub slug: String,
    pub trigger: String,
    pub model: String,
    pub tools: String,
    pub prompt: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct RosterTargetStatus {
    pub id: String,
    pub label: String,
    /// Path with the home folder shown as `~`.
    pub path: String,
    /// "in_sync" | "out_of_date" | "not_written" | "not_installed" | "error"
    pub state: String,
    pub detail: Option<String>,
    pub written: bool,
}

struct Target {
    id: &'static str,
    label: &'static str,
    /// Folder below $HOME that must exist for this harness to count as installed.
    top: &'static str,
}

const TARGETS: [Target; 3] = [
    Target { id: "claude", label: "Claude Code", top: ".claude" },
    Target { id: "antigravity", label: "Antigravity", top: ".gemini" },
    Target { id: "codex", label: "Codex", top: ".codex" },
];

pub fn validate_slug(slug: &str) -> Result<&str, String> {
    let s = slug.trim();
    if s.is_empty() || s.len() > 48 {
        return Err("Agent name must be 1 to 48 lowercase letters, digits, or hyphens.".into());
    }
    let bytes = s.as_bytes();
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return Err("Agent name must start with a lowercase letter or digit.".into());
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
    {
        return Err("Agent name can only use lowercase letters, digits, and hyphens.".into());
    }
    Ok(s)
}

fn yaml_quote(s: &str) -> String {
    let clean = s.replace('\r', " ").replace('\n', " ");
    let escaped = clean.trim().replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

fn target_rel_path(target_id: &str, slug: &str) -> Option<String> {
    match target_id {
        "claude" => Some(format!(".claude/agents/{slug}.md")),
        "antigravity" => Some(format!(".gemini/config/skills/agent-{slug}/SKILL.md")),
        "codex" => Some(format!(".codex/skills/agent-{slug}/SKILL.md")),
        _ => None,
    }
}

fn render_claude(spec: &RosterSpec, slug: &str) -> String {
    let mut out = String::from("---\n");
    out.push_str(&format!("name: {slug}\n"));
    let desc = if spec.trigger.trim().is_empty() {
        format!("Specialist subagent {slug}")
    } else {
        spec.trigger.trim().to_string()
    };
    out.push_str(&format!("description: {}\n", yaml_quote(&desc)));
    match spec.model.as_str() {
        "fast" => out.push_str("model: haiku\n"),
        "standard" => out.push_str("model: sonnet\n"),
        "pro" => out.push_str("model: opus\n"),
        _ => {}
    }
    if spec.tools == "read_only" {
        out.push_str("tools: Read, Grep, Glob\n");
    }
    out.push_str("---\n");
    out.push_str(MANAGED_MARKER);
    out.push('\n');
    out.push_str(spec.prompt.trim());
    out.push('\n');
    out
}

fn render_skill(spec: &RosterSpec, slug: &str) -> String {
    let trigger = if spec.trigger.trim().is_empty() {
        format!("Specialist subagent ({slug}).")
    } else {
        format!("Specialist subagent ({slug}). Use when: {}", spec.trigger.trim())
    };
    let tools_note = if spec.tools == "read_only" {
        "read-only"
    } else {
        "read + write"
    };
    let model_note = match spec.model.as_str() {
        "fast" => "fast",
        "standard" => "standard",
        "pro" => "pro",
        _ => "inherit",
    };
    format!(
        "---\nname: agent-{slug}\ndescription: {}\n---\n{MANAGED_MARKER}\n# Specialist Persona: {slug}\n\n> When delegating a task to this specialist, spawn a fresh subagent (model: {model_note}, tools: {tools_note}) and have it follow this persona directly instead of writing inline role instructions.\n\n{}\n",
        yaml_quote(&trigger),
        spec.prompt.trim()
    )
}

fn render_for(target_id: &str, spec: &RosterSpec, slug: &str) -> Option<String> {
    match target_id {
        "claude" => Some(render_claude(spec, slug)),
        "antigravity" | "codex" => Some(render_skill(spec, slug)),
        _ => None,
    }
}

fn home_dir() -> Result<PathBuf, String> {
    dirs::home_dir().ok_or_else(|| "Could not find home directory.".into())
}

fn status_one(home: &Path, target: &Target, spec: &RosterSpec, slug: &str) -> RosterTargetStatus {
    let rel = target_rel_path(target.id, slug).unwrap_or_default();
    let display_path = format!("~/{rel}");
    let base = RosterTargetStatus {
        id: target.id.into(),
        label: target.label.into(),
        path: display_path,
        state: String::new(),
        detail: None,
        written: false,
    };

    if !home.join(target.top).is_dir() {
        return RosterTargetStatus {
            state: "not_installed".into(),
            ..base
        };
    }

    let path = home.join(&rel);
    if !path.exists() {
        return RosterTargetStatus {
            state: "not_written".into(),
            ..base
        };
    }

    let existing = match fs::read_to_string(&path) {
        Ok(s) => s,
        Err(e) => {
            return RosterTargetStatus {
                state: "error".into(),
                detail: Some(e.to_string()),
                ..base
            }
        }
    };

    let managed = existing.contains(MANAGED_MARKER);
    let expected = render_for(target.id, spec, slug).unwrap_or_default();
    let state = if existing == expected {
        "in_sync"
    } else if managed {
        "out_of_date"
    } else {
        "error"
    };
    let detail = (!managed).then(|| "Existing file is not managed by Panguyuban.".into());
    RosterTargetStatus {
        state: state.into(),
        detail,
        written: managed,
        ..base
    }
}

fn status_in(home: &Path, spec: &RosterSpec) -> Result<Vec<RosterTargetStatus>, String> {
    let slug = validate_slug(&spec.slug)?;
    Ok(TARGETS.iter().map(|t| status_one(home, t, spec, slug)).collect())
}

fn remove_one(home: &Path, target_id: &str, slug: &str) -> Result<(), String> {
    let Some(rel) = target_rel_path(target_id, slug) else {
        return Ok(());
    };
    let path = home.join(&rel);
    if !path.exists() {
        return Ok(());
    }
    let existing = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    if !existing.contains(MANAGED_MARKER) {
        return Err(format!("Refusing to remove unmanaged file ~/{rel}."));
    }
    fs::remove_file(&path).map_err(|e| e.to_string())?;
    if target_id == "antigravity" || target_id == "codex" {
        if let Some(parent) = path.parent() {
            let _ = fs::remove_dir(parent);
        }
    }
    Ok(())
}

fn sync_in(home: &Path, spec: &RosterSpec, enabled_targets: &[String]) -> Result<Vec<RosterTargetStatus>, String> {
    let slug = validate_slug(&spec.slug)?;
    if spec.prompt.trim().is_empty() {
        return Err("Write personality instructions before syncing.".into());
    }

    for target in TARGETS {
        let wanted = enabled_targets.iter().any(|id| id == target.id);
        let installed = home.join(target.top).is_dir();
        if !installed {
            continue;
        }
        if !wanted {
            // Best-effort cleanup of previously synced copy when a target is unchecked.
            let _ = remove_one(home, target.id, slug);
            continue;
        }
        let Some(rel) = target_rel_path(target.id, slug) else {
            continue;
        };
        let path = home.join(&rel);
        if path.exists() {
            let existing = fs::read_to_string(&path).map_err(|e| e.to_string())?;
            if !existing.contains(MANAGED_MARKER) {
                return Err(format!("~/{rel} already exists and is not managed by Panguyuban."));
            }
        }
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let content = render_for(target.id, spec, slug).unwrap_or_default();
        fs::write(&path, content).map_err(|e| e.to_string())?;
    }

    status_in(home, spec)
}

fn remove_in(home: &Path, slug: &str) -> Result<(), String> {
    let slug = validate_slug(slug)?;
    for target in TARGETS {
        remove_one(home, target.id, slug)?;
    }
    Ok(())
}

pub fn status(spec: &RosterSpec) -> Result<Vec<RosterTargetStatus>, String> {
    status_in(&home_dir()?, spec)
}

pub fn sync(spec: &RosterSpec, targets: &[String]) -> Result<Vec<RosterTargetStatus>, String> {
    sync_in(&home_dir()?, spec, targets)
}

pub fn remove(slug: &str) -> Result<(), String> {
    remove_in(&home_dir()?, slug)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_spec() -> RosterSpec {
        RosterSpec {
            slug: "ts-craftsman".into(),
            trigger: "Strict TypeScript & React implementer".into(),
            model: "standard".into(),
            tools: "read_only".into(),
            prompt: "You are a senior TypeScript engineer.".into(),
        }
    }

    #[test]
    fn rejects_invalid_slugs() {
        for bad in ["", "../etc", "TS-Dev", "two words", "-leading", "a/b"] {
            assert!(validate_slug(bad).is_err(), "should reject {bad:?}");
        }
        assert_eq!(validate_slug("ts-craftsman-2").unwrap(), "ts-craftsman-2");
    }

    #[test]
    fn syncs_checks_and_removes_only_managed_files() {
        let dir = std::env::temp_dir().join(format!("pan-roster-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".claude")).unwrap();
        fs::create_dir_all(dir.join(".gemini")).unwrap();

        let spec = sample_spec();
        let before = status_in(&dir, &spec).unwrap();
        assert_eq!(before[0].state, "not_written");
        assert_eq!(before[1].state, "not_written");
        assert_eq!(before[2].state, "not_installed");

        let synced = sync_in(&dir, &spec, &["claude".into(), "antigravity".into()]).unwrap();
        assert_eq!(synced[0].state, "in_sync");
        assert_eq!(synced[1].state, "in_sync");

        let claude_text = fs::read_to_string(dir.join(".claude/agents/ts-craftsman.md")).unwrap();
        assert!(claude_text.contains("name: ts-craftsman"));
        assert!(claude_text.contains("model: sonnet"));
        assert!(claude_text.contains("tools: Read, Grep, Glob"));
        assert!(claude_text.contains(MANAGED_MARKER));

        let agy_text = fs::read_to_string(dir.join(".gemini/config/skills/agent-ts-craftsman/SKILL.md")).unwrap();
        assert!(agy_text.contains("name: agent-ts-craftsman"));
        assert!(agy_text.contains("Strict TypeScript & React implementer"));

        let mut edited = spec.clone();
        edited.prompt = "Updated rules.".into();
        let drift = status_in(&dir, &edited).unwrap();
        assert_eq!(drift[0].state, "out_of_date");

        remove_in(&dir, "ts-craftsman").unwrap();
        assert!(!dir.join(".claude/agents/ts-craftsman.md").exists());
        assert!(!dir.join(".gemini/config/skills/agent-ts-craftsman").exists());

        // Refuses to touch an unmanaged hand-written file.
        fs::create_dir_all(dir.join(".claude/agents")).unwrap();
        fs::write(dir.join(".claude/agents/ts-craftsman.md"), "hand-written").unwrap();
        assert!(sync_in(&dir, &spec, &["claude".into()]).is_err());
        assert!(remove_in(&dir, "ts-craftsman").is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
