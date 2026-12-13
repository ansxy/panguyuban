# Bots Section Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a dedicated **Bots** section to Panguyuban where users create custom specialist bots scoped to selected skills, plugins, and MCP servers, assign them to Roster specialists or other bots (delegate or handoff), and run them manually, in a live Space terminal, or on an in-process backend cron schedule.

**Architecture:** A new Rust module (`apps/panguyuban-desktop/src-tauri/src/bots.rs`) owns bot persistence (SQLite `app_data`), local capability discovery (`~/.claude` and `~/.gemini`), CLI argument assembly for fresh `claude` and `agy` sessions, child-process tracking with handoff chaining, and a Tokio cron loop tied to the Tauri app lifecycle. The React frontend (`apps/panguyuban-desktop/src/Bots.tsx`) adds a **Bots** sidebar section using Panguyuban's existing two-pane list/detail pattern and wires "Open in terminal" to `spaces.runIn`.

**Tech Stack:** Rust (`tokio`, `chrono`, `serde_json`, `panguyuban-core::SqliteStore`, Tauri 2), React 18, TypeScript, Vite.

**Spec:** `docs/superpowers/specs/2026-12-10-bots-section-design.md`

## Global Constraints

- Cron scheduler runs strictly inside Panguyuban's Rust backend; exiting Panguyuban stops the scheduler and terminates in-flight bot child processes (no `launchd` or external crontab).
- Storage uses existing `SqliteStore` `app_data` keys `"bots"` and `"bot_runs"` (no schema migrations).
- Every run launches a fresh `claude` or `agy` process resolved via `runtime::find_binary`; Claude runs always pass `--strict-mcp-config` so unselected MCPs never leak.
- Permission mode per bot is `"read_only" | "auto" | "bypass"`, defaulting to `"auto"`.
- Handoff chains enforce max depth 3 and reject self-loops; overlapping cron ticks for an already-running bot are skipped.
- `schedule.enabled` only pauses/resumes cron; manual **Run now** is always allowed.

## Review Focus

- **Malformed or partial cron expressions:** Invalid 5-field cron strings (empty, 4 fields, out-of-range numbers, `*/0`) must fail validation cleanly without panicking or firing every minute.
- **Self-loop or circular handoff chains (`A -> B -> A`):** Must stop at max depth 3 and reject `target == self` without spawning runaway processes.
- **Unselected MCP leakage on Claude:** When `bot.mcps` is empty, `--strict-mcp-config` must still be passed with no `--mcp-config`; when non-empty, only selected MCP keys from local config are written to the temp JSON file.
- **Missing or unreadable `~/.claude` / `~/.gemini` directories:** Capability discovery must return empty lists gracefully instead of erroring.
- **Stale `"running"` runs after a crash:** On load/startup, any persisted `BotRun` still marked `"running"` with no live child process must not block future runs or show as stuck forever.

---

### Task 1: Bot Data Model, Persistence, and 5-Field Cron Matcher

**Files:**
- Create: `apps/panguyuban-desktop/src-tauri/src/bots.rs`
- Modify: `apps/panguyuban-desktop/src-tauri/src/lib.rs` (add `mod bots;`)

**Interfaces:**
- Consumes: `panguyuban_core::storage::SqliteStore`, `chrono::{Datelike, NaiveDateTime, Timelike}`
- Produces:
  - `BotConfig`, `BotAssignedAgent`, `BotSchedule`, `BotRun`, `BotsState`
  - `pub fn load_bots(store: &SqliteStore) -> Result<Vec<BotConfig>, String>`
  - `pub fn save_bot(store: &SqliteStore, bot: BotConfig) -> Result<Vec<BotConfig>, String>`
  - `pub fn delete_bot(store: &SqliteStore, id: &str) -> Result<Vec<BotConfig>, String>`
  - `pub fn load_runs(store: &SqliteStore) -> Result<Vec<BotRun>, String>`
  - `pub fn append_or_update_run(store: &SqliteStore, run: BotRun) -> Result<Vec<BotRun>, String>`
  - `pub fn cron_matches(expr: &str, dt: &NaiveDateTime) -> Result<bool, String>`

- [ ] **Step 1: Write failing unit tests in `bots.rs`**

Add `#[cfg(test)] mod tests` testing:
1. `cron_matches_wildcard_step_range_and_list`: verifies `*/15 * * * *`, `0 9 * * 1-5`, `30 8,18 * * *`, and rejects `""`, `"* * *"`, `"*/0 * * * *"`, `"60 * * * *"`.
2. `persists_normalizes_and_deletes_bots_in_sqlite`: saves a bot with invalid `harness`/`permissionMode` into a temp `SqliteStore`, asserts normalization (`"claude"`, `"auto"`), updates it by `id`, deletes it.
3. `caps_run_history_and_reconciles_stale_running_entries`: inserts >50 runs, asserts cap at 50; verifies a persisted `"running"` run with no live process is marked `"failed"` by `reconcile_stale_runs`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cargo test -p panguyuban-desktop bots::tests`
Expected: FAIL (module/functions not yet implemented).

- [ ] **Step 3: Implement models, normalization, SQLite persistence, and `cron_matches` in `apps/panguyuban-desktop/src-tauri/src/bots.rs`**

Define serde `#[serde(rename_all = "camelCase")]` structs matching the spec (`BotConfig`, `BotAssignedAgent`, `BotSchedule`, `BotRun`), normalize unknown `harness` to `"claude"`, unknown `permission_mode` to `"auto"`, clamp `timeout_secs` to `30..=1800` (default `300`), cap `bot_runs` to 50 newest entries and `output` to 64 KB. Implement 5-field cron parser (`min 0..=59`, `hour 0..=23`, `dom 1..=31`, `month 1..=12`, `dow 0..=6` with `7` mapped to `0`). Register `mod bots;` in `lib.rs`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cargo test -p panguyuban-desktop bots::tests`
Expected: PASS (3 passed).

- [ ] **Step 5: Commit**

```bash
git add apps/panguyuban-desktop/src-tauri/src/bots.rs apps/panguyuban-desktop/src-tauri/src/lib.rs
git commit -m "bots: add data model, sqlite persistence, and 5-field cron matcher"
```

---

### Task 2: Local Capability Discovery (Skills, Plugins, MCPs)

**Files:**
- Modify: `apps/panguyuban-desktop/src-tauri/src/bots.rs`

**Interfaces:**
- Consumes: `std::fs`, `serde_json::Value`
- Produces:
  - `CapabilityItem { name: String, source: String, path: String, harness: String }`
  - `DiscoveredCapabilities { skills: Vec<CapabilityItem>, plugins: Vec<CapabilityItem>, mcps: Vec<CapabilityItem> }`
  - `pub fn discover_capabilities_in(home: &Path) -> DiscoveredCapabilities`
  - `pub fn discover_capabilities() -> DiscoveredCapabilities`
  - `pub fn filtered_mcp_config_json(home: &Path, selected: &[String]) -> Option<String>`

- [ ] **Step 1: Write failing unit tests in `bots.rs`**

Add tests:
1. `discovers_skills_plugins_and_mcps_from_temp_home`: creates a temp home with `.claude/skills/foo/SKILL.md`, `.gemini/config/skills/bar/SKILL.md`, `.claude/plugins/my-plug/`, `.gemini/config/plugins/superpowers/`, `.claude.json` (`mcpServers: {"github": {...}, "linear": {...}}`), `.gemini/settings.json` (`mcpServers: {"postgres": {...}}`); asserts all are discovered with sorted, deduplicated names.
2. `discovery_handles_missing_directories_gracefully`: empty temp home returns empty vecs without error.
3. `filtered_mcp_config_includes_only_selected_servers`: selects `["github"]`, asserts resulting JSON has `"github"` and excludes `"linear"`; empty selection returns `None`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cargo test -p panguyuban-desktop bots::tests`
Expected: FAIL (discovery functions not defined).

- [ ] **Step 3: Implement `discover_capabilities_in`, `discover_capabilities`, and `filtered_mcp_config_json`**

Scan:
- Skills: `~/.claude/skills/*/SKILL.md`, `~/.agents/skills/*/SKILL.md`, `~/.gemini/config/skills/*/SKILL.md`, `~/.gemini/antigravity-cli/builtin/skills/*/SKILL.md`
- Plugins: subdirectories of `~/.claude/plugins/` and `~/.gemini/config/plugins/`
- MCPs: `mcpServers` keys in `~/.claude.json`, `~/.claude/settings.json`, `~/.gemini/settings.json`, `~/.gemini/config/mcp_config.json`
Sort each list by `name` and deduplicate by `(name, harness)`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cargo test -p panguyuban-desktop bots::tests`
Expected: PASS (6 passed).

- [ ] **Step 5: Commit**

```bash
git add apps/panguyuban-desktop/src-tauri/src/bots.rs
git commit -m "bots: discover local skills, plugins, and MCP servers"
```

---

### Task 3: Fresh Session Runner, Handoff Chaining, Cron Scheduler, and Tauri Commands

**Files:**
- Modify: `apps/panguyuban-desktop/src-tauri/src/bots.rs`
- Modify: `apps/panguyuban-desktop/src-tauri/src/lib.rs`

**Interfaces:**
- Consumes: `crate::runtime::find_binary`, `Task 1` & `Task 2` functions, `SqliteStore`
- Produces:
  - `pub struct BotManager` (managed Tauri state, `Arc<BotManager>`)
  - `pub fn build_cli_invocation(...) -> CliInvocation` (args, stdin, optional temp MCP file)
  - `pub fn build_terminal_command(bot: &BotConfig, home: &Path, roster: &[RosterEntry], bots: &[BotConfig]) -> String`
  - `BotManager::run_bot(&self, store: SqliteStore, bot_id: String, trigger: &str, upstream_output: Option<String>, depth: u8) -> Result<BotRun, String>`
  - `BotManager::stop_bot(&self, bot_id: &str) -> Result<(), String>`
  - `BotManager::stop_all(&self)`
  - `BotManager::start_scheduler(self: Arc<Self>, store: SqliteStore)`
  - Tauri commands in `lib.rs`: `bots_list`, `bots_save`, `bots_delete`, `bots_runs`, `bots_discover_capabilities`, `bots_run_now`, `bots_stop`, `bots_terminal_command`

- [ ] **Step 1: Write failing unit tests in `bots.rs`**

Add tests:
1. `claude_invocation_respects_permission_mode_mcps_plugins_and_delegate`:
   - `read_only` -> `--allowedTools Read,Grep,Glob`, `--strict-mcp-config`, no `--mcp-config` when `mcps` empty
   - `auto` -> `--permission-mode acceptEdits`, `--strict-mcp-config`, `--mcp-config <path>`, `--plugin-dir <path>`
   - `bypass` -> `--dangerously-skip-permissions`
   - `assignedAgent` with `mode: "delegate"` -> `--agents <json>` containing target agent description & prompt
2. `agy_invocation_respects_permission_mode_and_model`:
   - `read_only` -> `--mode plan`; `auto` -> `--mode auto`; `bypass` -> `--dangerously-skip-permissions`; includes `--output-format json` and optional `--model`.
3. `terminal_command_omits_print_flag_and_stays_interactive`:
   - Verifies `build_terminal_command` does not pass `-p`, only adds `--dangerously-skip-permissions` when `permission_mode == "bypass"`, and quotes paths safely.
4. `handoff_rejects_self_loop_and_caps_depth`:
   - Asserts `next_handoff_target` returns `None` when `target_id == bot.id` or `depth >= 3`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cargo test -p panguyuban-desktop bots::tests`
Expected: FAIL (invocation builders not defined).

- [ ] **Step 3: Implement `CliInvocation`, `BotManager`, handoff chaining, and Tokio cron loop in `bots.rs`**

- `BotManager` holds `Mutex<HashMap<String, i32>>` (active `bot_id -> child pid`) and `Mutex<HashMap<String, String>>` (`last_fired_minute` per `bot_id`).
- `run_bot` rejects duplicate concurrent run for the same `bot_id`, persists a `"running"` `BotRun`, spawns the child via `std::process::Command` in a blocking task with timeout + stdout/stderr capture, updates `BotRun` to `"succeeded"` / `"failed"` / `"stopped"`, cleans up any temp MCP JSON file, and triggers `handoff` (bot or roster) on success when `assignedAgent.mode == "handoff"` and `depth < 3`.
- Roster handoff loads roster entries from `SqliteStore` `app_data("roster")`, inherits triggering bot's harness and `cwd`, passes no MCPs/plugins, maps Roster `tools == "read_only"` -> `"read_only"` and `model` (`fast`/`standard`/`pro`), and records `BotRun` with `bot_id = triggering_bot.id` and `target_label = Some("roster:<slug>")`.
- `start_scheduler` spawns a Tokio loop sleeping 30s (using `std::thread::sleep` in a dedicated thread or `tokio::task::spawn_blocking` loop with `AtomicBool` shutdown flag since `tokio` doesn't enable the `time` feature!) that checks `load_bots`, evaluates `cron_matches` against `chrono::Local::now().naive_local()`, skips if `last_fired_minute == current_minute` or bot is already running, and kicks off `run_bot`.
- Wire `BotManager` into `lib.rs`: register commands, call `reconcile_stale_runs` + `start_scheduler` on startup, and call `bot_manager.stop_all()` on `tauri::RunEvent::Exit`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `cargo test -p panguyuban-desktop bots::tests`
Expected: PASS (all `bots::tests` pass).

- [ ] **Step 5: Commit**

```bash
git add apps/panguyuban-desktop/src-tauri/src/bots.rs apps/panguyuban-desktop/src-tauri/src/lib.rs
git commit -m "bots: add session runner, handoff chaining, cron scheduler, and Tauri commands"
```

---

### Task 4: Frontend API Bindings and Pure Bot Helpers

**Files:**
- Modify: `apps/panguyuban-desktop/src/api.ts`
- Create: `apps/panguyuban-desktop/src/bots_logic.ts`
- Create: `apps/panguyuban-desktop/src/bots_logic.check.mjs`

**Interfaces:**
- Consumes: `window.__TAURI_INTERNALS__.invoke`
- Produces:
  - In `api.ts`: `BotConfig`, `BotRun`, `CapabilityItem`, `DiscoveredCapabilities`, `botsList`, `botsSave`, `botsDelete`, `botsRuns`, `botsDiscoverCapabilities`, `botsRunNow`, `botsStop`, `botsTerminalCommand`
  - In `bots_logic.ts`: `CRON_PRESETS`, `blankBot()`, `describeCron(expr: string): string`, `isValidCron(expr: string): boolean`

- [ ] **Step 1: Write failing self-check in `apps/panguyuban-desktop/src/bots_logic.check.mjs`**

Test `isValidCron` (valid 5-field expressions vs invalid 4-field / `*/0` / `60 * * * *`), `describeCron` (human-readable labels for common presets + fallback), and `blankBot()` defaults (`harness: "claude"`, `permissionMode: "auto"`, `schedule.enabled: false`, `timeoutSecs: 300`).

- [ ] **Step 2: Run check to verify it fails**

Run: `node apps/panguyuban-desktop/src/bots_logic.check.mjs`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `bots_logic.ts` and add IPC types/functions to `api.ts`**

Follow the exact `window.__TAURI_INTERNALS__?.invoke` pattern used by `morning_check` and `roster` in `api.ts`.

- [ ] **Step 4: Run check and typecheck**

Run: `node apps/panguyuban-desktop/src/bots_logic.check.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add apps/panguyuban-desktop/src/api.ts apps/panguyuban-desktop/src/bots_logic.ts apps/panguyuban-desktop/src/bots_logic.check.mjs
git commit -m "desktop: add bots API bindings and cron helpers"
```

---

### Task 5: Bots UI Section and Sidebar/Spaces Integration

**Files:**
- Create: `apps/panguyuban-desktop/src/Bots.tsx`
- Modify: `apps/panguyuban-desktop/src/App.tsx` (add `"bots"` to `SectionKey`, sidebar nav item, render `<BotsView />`, pass `onOpenInTerminal={(cwd, cmd) => { spaces.runIn(cwd, cmd); handleMenuSelect("terminal"); }}`)
- Modify: `apps/panguyuban-desktop/src/ui.tsx` (add `"bots"` icon if needed, or reuse `"agents"` / add a clean robot/bot SVG icon)
- Modify: `apps/panguyuban-desktop/src/styles/app.css` (minimal bot-specific classes reusing existing `.ticket-rows`, `.detail-*`, `.field` tokens)

**Interfaces:**
- Consumes: `api.ts` bots functions, `bots_logic.ts`, `HarnessIcon` from `Agents.tsx`, `useRoster` from `Roster.tsx`, `spaces.runIn` via `onOpenInTerminal` prop
- Produces: `export function BotsView(props: { splitter: React.ReactNode; focusButton: React.ReactNode; onOpenInTerminal: (cwd: string, command: string) => void; onRunningChange?: (count: number) => void })`

- [ ] **Step 1: Implement `apps/panguyuban-desktop/src/Bots.tsx`**

Two-pane layout matching `Agents.tsx` / `Roster.tsx`:
- Left pane: header with "+ New bot" button, bot list showing `<HarnessIcon harness={bot.harness} size={13} />`, bot name, schedule badge (cron summary or "Manual"), last run status pill, and quick **Run** / **Stop** action.
- Right pane:
  - Action bar: **Run now**, **Open in terminal**, **Stop** (when running), **Save**, **Duplicate**, **Delete**.
  - **Configuration** section: Name, Description, Harness (`Claude` / `Antigravity`), Permission mode (`Read-only` / `Auto` / `Full bypass`), Model (optional), Working folder (`cwd`), Specialty prompt, Task prompt.
  - **Capabilities** section: Refresh button + selectable checklists for discovered **Skills**, **Plugins**, and **MCP servers** (filtered/grouped cleanly, showing count selected).
  - **Assign to Agent** section: Target picker (None / Roster specialists / other Bots, excluding self) + Mode (`Hand off on finish` vs `Delegate mid-run`).
  - **Schedule (Cron)** section: Enabled toggle, preset chips (`Every 30m`, `Hourly`, `Daily 9:00`, `Weekdays 9:00`), 5-field cron input with live validation & description, note: *"Runs while Panguyuban is open; stops automatically when you quit."*
  - **Run History** section: Recent runs for this bot (including linked Roster handoffs via `targetLabel`), polling every 3s while any run is `"running"`, expandable output/error block.

- [ ] **Step 2: Wire `"bots"` into `App.tsx`, `ui.tsx`, and `app.css`**

Add `"bots"` to `SectionKey`, add a **Bots** nav item in the sidebar (with running count badge when > 0), render `<BotsView />` in the main stage, and wire `onOpenInTerminal` to `spaces.runIn(cwd, command)` + switch to `"terminal"`.

- [ ] **Step 3: Verify Rust tests, JS self-check, and full frontend production build**

Run:
```bash
cargo test -p panguyuban-desktop bots::tests
node apps/panguyuban-desktop/src/bots_logic.check.mjs
npm --prefix apps/panguyuban-desktop run build
```
Expected: All Rust `bots::tests` PASS, `bots_logic.check.mjs` PASS, `tsc --noEmit && vite build` exit 0.

- [ ] **Step 4: Commit**

```bash
git add apps/panguyuban-desktop/src/Bots.tsx apps/panguyuban-desktop/src/App.tsx apps/panguyuban-desktop/src/ui.tsx apps/panguyuban-desktop/src/styles/app.css
git commit -m "desktop: add Bots section with capability scoping, agent assignment, and backend cron"
```
