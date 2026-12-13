#!/usr/bin/env python3
"""Inserts 4 starter Dev & Work bots into Panguyuban's local SQLite state.db without overwriting existing bots."""

import json
import os
import sqlite3

DB_PATH = os.path.expanduser("~/Library/Application Support/panguyuban/state.db")

NEW_BOTS = [
    {
        "id": "bot-morning-pr-briefing",
        "name": "Morning PR & Repo Briefing",
        "description": "Summarizes open PRs, failing CI, review comments, and unpushed branches",
        "specialtyPrompt": (
            "You are a concise engineering chief-of-staff. Inspect local git status/branches and "
            "GitHub PRs (via gh CLI if available) and surface only what needs action first."
        ),
        "taskPrompt": (
            "Check git status, unpushed commits, and open PRs (with CI status and unresolved review comments) "
            "in this workspace. Return a crisp 5-bullet priority list of what needs attention first today."
        ),
        "harness": "claude",
        "model": None,
        "permissionMode": "auto",
        "cwd": "/Users/ansar/project/panguyuban",
        "skills": [],
        "plugins": [],
        "mcps": [],
        "assignedAgent": None,
        "schedule": {"enabled": True, "cron": "0 9 * * 1-5"},
        "timeoutSecs": 300,
    },
    {
        "id": "bot-dependency-security-watch",
        "name": "Dependency & Security Watch",
        "description": "Weekly check for high-severity advisories and outdated dependencies",
        "specialtyPrompt": (
            "You are a pragmatic security and dependency engineer. Ignore low-severity noise and focus "
            "strictly on high/critical vulnerabilities and meaningful upgrades with clear upgrade steps."
        ),
        "taskPrompt": (
            "Audit dependencies in this repository (e.g. npm audit / cargo audit / outdated checks where available). "
            "Report only high/critical vulnerabilities or major outdated packages worth upgrading, with exact commands."
        ),
        "harness": "claude",
        "model": None,
        "permissionMode": "auto",
        "cwd": "/Users/ansar/project/panguyuban",
        "skills": [],
        "plugins": [],
        "mcps": [],
        "assignedAgent": None,
        "schedule": {"enabled": True, "cron": "0 10 * * 1"},
        "timeoutSecs": 300,
    },
    {
        "id": "bot-daily-standup-writer",
        "name": "Daily Standup Writer",
        "description": "Drafts a 3-line Yesterday / Today / Blockers update from git history",
        "specialtyPrompt": (
            "You write crisp, human, Slack-ready daily standup updates based on real git commits "
            "and working tree state. No fluff, no corporate jargon."
        ),
        "taskPrompt": (
            "Inspect git log from the last 24 hours and current uncommitted work in this repo. "
            "Draft a short standup update with 3 sections: Yesterday, Today, Blockers (3-5 bullets total)."
        ),
        "harness": "claude",
        "model": None,
        "permissionMode": "auto",
        "cwd": "/Users/ansar/project/panguyuban",
        "skills": [],
        "plugins": [],
        "mcps": [],
        "assignedAgent": None,
        "schedule": {"enabled": True, "cron": "30 9 * * 1-5"},
        "timeoutSecs": 300,
    },
    {
        "id": "bot-nightly-code-health",
        "name": "Nightly Code Health Scout",
        "description": "Scans files changed today for bugs, TODOs, and missing tests",
        "specialtyPrompt": (
            "You are a senior code reviewer focused on real bugs, unhandled edge cases, "
            "and missing tests in recently changed files. Skip style nitpicks."
        ),
        "taskPrompt": (
            "Review files changed in git today (both committed in the last 12 hours and currently modified). "
            "Flag only concrete bugs, edge cases, risky shortcuts, or missing tests with file:line references."
        ),
        "harness": "claude",
        "model": None,
        "permissionMode": "auto",
        "cwd": "/Users/ansar/project/panguyuban",
        "skills": [],
        "plugins": [],
        "mcps": [],
        "assignedAgent": None,
        "schedule": {"enabled": True, "cron": "0 18 * * 1-5"},
        "timeoutSecs": 300,
    },
]


def main() -> None:
    conn = sqlite3.connect(DB_PATH)
    row = conn.execute("SELECT value FROM app_data WHERE key = ?", ("bots",)).fetchone()
    existing = json.loads(row[0]) if row else []
    existing_ids = {b.get("id") for b in existing}
    added = [b for b in NEW_BOTS if b["id"] not in existing_ids]
    merged = existing + added
    conn.execute(
        "INSERT INTO app_data (key, value, updated_at) "
        "VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        ("bots", json.dumps(merged)),
    )
    conn.commit()
    print(f"Inserted {len(added)} bots into {DB_PATH} (total: {len(merged)})")


if __name__ == "__main__":
    main()
