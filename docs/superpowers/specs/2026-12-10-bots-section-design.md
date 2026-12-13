# Bots Section Design

Date: 2026-12-10

## Intent & Why

Panguyuban tracks live agent sessions, lets you define specialist personas in **Roster**, and runs one fixed scheduled job (**Morning Check**). What's missing is a general **Bots** section (inspired by `orca.dev/bots`) where you can define your own autonomous bots—each with its own specialty, scoped **plugins, MCPs, and skills**, optional **agent assignment/handoff**, and optional **cron schedule**—and run them as fresh `claude` or `agy` sessions directly from Panguyuban.

## Goals

- **Self-managed custom bots:** Create, edit, pause/resume schedules, duplicate, and delete bots in a dedicated **Bots** section in the sidebar.
- **Specialty + capability scoping:** Each bot defines a specialty prompt (like Roster), harness (`claude` or `antigravity`), optional model, working folder (`cwd`), and explicit assignments for **skills**, **plugins**, and **MCP servers** discovered from the user's local `~/.claude/` and `~/.gemini/` setups.
- **Fresh session per run:** Every bot run starts a fresh `claude` or `agy` session configured with only that bot's assigned capabilities.
- **Assign to another agent:** A bot can be assigned to a Roster specialist or another Bot—either as a **delegate/collaborator** available during the run or as a **hand-off target** triggered automatically when the bot completes.
- **Backend-attached cron scheduler:** Bots can run on a 5-field cron schedule managed inside Panguyuban's Rust backend. When Panguyuban exits, the scheduler exits too—no `launchd` agents or orphan background daemons.
- **Manual run + live terminal option:** Run any bot on demand with saved run history/output, or launch the same fresh scoped session directly in a Panguyuban Space terminal to step in interactively.

## Non-Goals

- External chat/webhook triggers (Slack, Telegram, GitHub webhooks, Gmail).
- Cloud execution or remote workers—everything runs locally using the user's installed `claude` and `agy` CLIs and subscriptions.
- Running schedules while Panguyuban is closed (`launchd` / `cron` crontab installation).
- Replacing `MorningCheck` or `Roster`—Bots builds alongside them and can reference Roster specialists.

## Anti-Goals

- **No orphan processes:** Exiting Panguyuban must stop the scheduler and terminate any in-flight bot child processes cleanly.
- **No silent full-access leakage:** When a bot selects specific MCPs/plugins/skills, it should not silently inherit unrelated MCPs if the harness supports scoping (`claude --strict-mcp-config`).
- **No infinite handoff loops:** Bot-to-bot handoffs must enforce a max chain depth (e.g., 3) and reject self-loops.
- **No overlapping runs of the same bot:** If a cron tick fires while that bot is already running, skip the tick and record/ignore rather than spawning duplicates.

## Constraints

- **Stack:** Tauri 2 + Rust backend (`apps/panguyuban-desktop/src-tauri/src/bots.rs`), React + TypeScript frontend (`apps/panguyuban-desktop/src/Bots.tsx`), persisted in Panguyuban's existing SQLite `app_data` store (`SqliteStore`), no new database tables required.
- **Harnesses:** `claude` and `antigravity` (`agy`), resolved via `runtime::find_binary` so Finder-launched builds find binaries in `~/.local/bin` and `/opt/homebrew/bin`.
- **Single binary lifecycle:** Cron scheduler runs as a Tokio background task spawned during Tauri app setup and tied to the app process.

## Data Model (Author's Call)

Persisted under SQLite `app_data` keys `"bots"` (list of `BotConfig`) and `"bot_runs"` (recent `BotRun` history, capped to last 50 runs total or 10 per bot):

```ts
export type BotHarness = "claude" | "antigravity";

export interface BotConfig {
  id: string;
  name: string;
  description: string;        // 1-line summary shown in list
  specialtyPrompt: string;    // System/persona instructions (like Roster)
  taskPrompt: string;         // What to do on each scheduled/manual run
  harness: BotHarness;
  model: string | null;       // Optional model override
  permissionMode: "read_only" | "auto" | "bypass"; // Default: "auto"
  cwd: string;                // Working folder (~ allowed)
  skills: string[];           // Skill names/paths assigned to this bot
  plugins: string[];          // Plugin names/paths assigned to this bot
  mcps: string[];             // MCP server names assigned to this bot
  assignedAgent: {            // Optional delegation or handoff target
    kind: "roster" | "bot";
    id: string;               // Roster slug or BotConfig.id
    mode: "handoff" | "delegate";
  } | null;
  schedule: {
    enabled: boolean;         // Pauses/resumes cron only; manual runs always allowed
    cron: string;             // Standard 5-field cron (local time), e.g. "0 9 * * 1-5"
  };
  timeoutSecs: number;        // Default 300s
}

export interface BotRun {
  id: string;
  botId: string;              // Triggering bot's id (also used for Roster handoffs)
  targetLabel: string | null; // Set on Roster handoffs (e.g. "roster:qa-reviewer")
  trigger: "manual" | "cron" | "handoff";
  harness: BotHarness;
  status: "running" | "succeeded" | "failed" | "stopped";
  startedAtMs: number;
  finishedAtMs: number | null;
  output: string;             // Final text output (capped, e.g. 64 KB)
  error: string | null;
  handoffRunId: string | null;
}
```

## Capability Discovery

A new Tauri command `bots_discover_capabilities` scans local harness directories on demand (never failing if a directory is missing):

- **Skills:**
  - `~/.claude/skills/*/SKILL.md` and `~/.agents/skills/*/SKILL.md`
  - `~/.gemini/config/skills/*/SKILL.md` and `~/.gemini/antigravity-cli/builtin/skills/*/SKILL.md`
- **Plugins:**
  - `~/.claude/plugins/` (installed plugin folders)
  - `~/.gemini/config/plugins/` (installed plugin folders)
- **MCP servers:**
  - `~/.claude.json` (`mcpServers`) and `~/.claude/settings.json` (`mcpServers`)
  - `~/.gemini/settings.json` / `~/.gemini/config/mcp_config.json` (`mcpServers`)
- **Assignable agents:**
  - Existing Roster specialists (from `roster` storage) and other saved `BotConfig` entries.

Each discovered item returns `{ name, source, path, harness }` so the Bot editor renders simple checkboxes/chips instead of making the user type file paths by hand.

## Fresh Session Execution

When a bot runs (via **Run now**, **cron**, or **handoff**):

1. **Prompt assembly:**
   - Combines `specialtyPrompt`, assigned skills instructions (referencing selected skill paths/names), delegate instructions (if `assignedAgent.mode === "delegate"`, instructs the bot to delegate to that Roster agent / bot persona), and `taskPrompt` (plus upstream handoff output if `trigger === "handoff"`).
2. **Permission mode (`permissionMode`):**
   - `"read_only"`: `claude` passes `--allowedTools Read,Grep,Glob`; `agy` passes `--mode plan`.
   - `"auto"` (default): `claude` passes `--permission-mode acceptEdits`; `agy` passes `--mode auto`.
   - `"bypass"`: `claude` passes `--dangerously-skip-permissions`; `agy` passes `--dangerously-skip-permissions`.
   - "Open in terminal" stays interactive by default (omits `-p` and only passes `--dangerously-skip-permissions` if `permissionMode === "bypass"`).
3. **Claude invocation (`claude -p`):**
   - Uses `--output-format json`, `--append-system-prompt <specialty>`, optional `--model <model>`, and the `permissionMode` flags above.
   - If `mcps` is non-empty: writes a temporary filtered MCP config JSON containing only the selected server entries and passes `--strict-mcp-config --mcp-config <tmp.json>`. If `mcps` is empty: passes `--strict-mcp-config` (no MCPs).
   - For each selected plugin path: passes `--plugin-dir <path>`.
   - If `assignedAgent.mode === "delegate"`: passes `--agents <json>` registering the target Bot or Roster specialist as a callable subagent (plus prompt guidance on when to delegate to it).
   - Working directory set to expanded `bot.cwd`.
   - Note: unlike `agent_runtime::ClaudeRuntime::complete` (which disables all tools via `--tools ""`), bots run with tools enabled so they can actually use their assigned MCPs, plugins, and skills.
4. **Antigravity invocation (`agy -p`):**
   - Uses `-p <combined_prompt> --output-format json`, optional `--model <model>`, and the `permissionMode` flags above.
   - Passes selected skill/plugin/MCP guidance and (when `assignedAgent.mode === "delegate"`) the target agent's persona instructions so Antigravity can spawn a subagent with that role.
   - Working directory set to expanded `bot.cwd`.
5. **Live terminal launch ("Open in terminal"):**
   - Builds the interactive equivalent command (`claude ...` or `agy ...` without `-p`) and hands it to Panguyuban's existing `spaces.runIn(cwd, command)` so the user gets a live interactive session in a Space with the exact same capabilities.
6. **Handoff chaining (`assignedAgent.mode === "handoff"`):**
   - If a run succeeds and `assignedAgent` has `mode === "handoff"`:
     - If `kind === "bot"` and chain depth < 3 and target != self: automatically triggers the target bot with `trigger: "handoff"` and passes the previous run's output as context, linking `handoffRunId`.
     - If `kind === "roster"` (author's call): runs a follow-up fresh session inheriting the triggering bot's harness and `cwd`, with no extra MCPs/plugins, applying the Roster specialist's `tools` (`read_only` -> read-only mode) and `model` (`fast`/`standard`/`pro`), and records the `BotRun` under the triggering bot's `botId` with `targetLabel: "roster:<slug>"`.

## Backend Cron Scheduler

- Runs inside Panguyuban's Rust backend via a Tokio task spawned in `lib.rs` setup.
- Wakes every 30 seconds, evaluates each enabled bot's 5-field cron expression against local time (`chrono::Local`), and tracks `last_fired_minute` (`YYYY-MM-DD HH:MM`) per bot in memory so each minute triggers at most once.
- Uses a lightweight, zero-dependency 5-field cron matcher in `bots.rs` (supporting `*`, `*/n`, `a-b`, `a,b`, and single integers for minute/hour/day-of-month/month/day-of-week) with unit tests.
- Skips firing if that bot already has an active `running` process.
- Tracks active child PIDs in a shared `BotManager` so **Stop** can terminate a running bot and app exit cleans up running children.

## UI Layout (Author's Call)

- **Sidebar:** New **Bots** entry in the Build/Dev sidebar group (matching existing nav items, with a running/active count badge when bots are running).
- **Two-pane workspace** (matching Agents / Roster / Requests):
  - **Left pane (Bot list):** "+ New bot" button, list of bots showing name, harness icon (Claude / Antigravity / Gemini), cron badge (or "Manual"), last run status/time, and quick **Run** button.
  - **Right pane (Bot detail):**
    - Header: Bot name, **Run now**, **Open in terminal**, **Stop** (when running), **Save**, **Delete**.
    - Tabs or stacked sections:
      1. **Configuration:** Name, description, harness (`Claude` / `Antigravity`), model, working folder, specialty prompt, task prompt.
      2. **Capabilities:** Checklists for discovered **Skills**, **Plugins**, and **MCPs** (with a refresh button).
      3. **Assignment & Schedule:** Optional **Assign to agent** picker (Roster specialist or another Bot + `Delegate` vs `Hand off on finish`), and **Cron schedule** toggle + preset buttons (`Every hour`, `Daily 9am`, `Weekdays 9am`) + 5-field cron input with human-readable next-run preview.
      4. **Runs:** Recent run history with status, trigger (`Manual` / `Cron` / `Handoff`), duration, and expandable output/error log.

## Left to the Builder

- Exact CSS class names and visual spacing (following existing `app.css` tokens and two-pane conventions).
- Exact Tauri command names and TypeScript helper structure in `api.ts`.
- Whether to include 2–3 optional starter templates when creating a new bot (e.g. blank, PR reviewer, repo health check).
- Exact cap on persisted run output size and number of retained runs per bot.
