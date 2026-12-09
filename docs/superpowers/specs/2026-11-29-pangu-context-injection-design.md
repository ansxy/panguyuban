# `pangu` Context Injection & Observation Masking — Design

Date: 2026-11-29
Status: Draft

## Intent

When using `pangu` to initialize a new project or maintain an existing repository across multiple sessions in a waterfall (feature-by-feature) cadence, two context problems show up immediately:

1. **Cross-session amnesia:** Every new `pangu` session starts with an empty `Conversation`. On existing repos—especially ones without a changelog or docs—the agent has no idea what features were recently delivered and burns turns re-discovering the codebase or duplicating work.
2. **Mid-session context bloat:** `Harness::run_turn` currently keeps every tool output (up to 20,000 chars each) verbatim in `Conversation.messages` for up to 200 steps. After a handful of file reads or searches, tens of thousands of stale tokens are resent on every API call.

This design adds two minimal, evidence-backed mechanisms to `pangu` and `agent-runtime`:

- A **Compact Project Ledger** owned by Panguyuban (stored per repo in Panguyuban's local app data) that automatically records short `implemented:` / `fixed:` / `changed:` one-liners and injects them at session start.
- **Deterministic Observation Masking** inside `Harness` that replaces older, bulky tool outputs with 1-line placeholders—cutting token cost without extra LLM calls.

### Why only these two (research basis)

- **Compact ledger over verbose repo docs:** Anthropic (*Effective Harnesses for Long-Running Agents*) shows persistent progress/feature ledgers fix cross-session amnesia; ETH Zurich (*Evaluating AGENTS.md*, arXiv:2602.11988) shows verbose or LLM-generated repo-context prose *hurts* solve rates (~-3%) and inflates cost (+20%+). Keeping the ledger strictly factual and bounded avoids context pollution.
- **Observation masking over LLM summarization:** JetBrains Research (*The Complexity Trap*, SWE-bench Verified) found deterministic observation masking halves token cost and matches or beats LLM summarization with zero extra LLM calls, latency, or summary distortion.
- **Deferring on-demand skills (`load_skill`):** `pangu` currently loads only 2 skills (`work-on-project` 895 bytes + `endpoint-requests` 2,132 bytes = ~750 tokens total). Progressive disclosure adds tool-schema overhead and false-negative trigger risk without meaningful savings until the skill library grows (~8–10+ skills).

## Goals

- **Per-repo project ledger owned by Panguyuban:** Stored outside the user's git repository so repos stay clean and repos without changelogs still get continuity.
- **Ultra-low-token format:** Short, tagged one-liners (`implemented: ...`, `fixed: ...`, `changed: ...`) with a strict cap on injected size so the system prompt never bloats.
- **Automatic bootstrap on existing repos:** First time `pangu` opens an existing git repo with no ledger yet, seed it once from recent git history; brand-new repos start empty.
- **Automatic updates with no confirmation prompt:** When a `pangu` turn modifies files and finishes, append concise ledger entry/entries automatically without interrupting the user.
- **Deterministic observation masking in `Harness`:** Keep recent tool outputs verbatim and mask older bulky outputs before sending `messages` to `ChatModel::chat`, while preserving full outputs in `runs/*.jsonl`.

## Non-goals (this version)

- **`pangu claude`, `AntigravityRuntime`, and Desktop Guided Builder (`build-next-story`).** Scope is strictly the built-in `pangu` CLI and `crates/agent-runtime`.
- **On-demand skills / progressive disclosure (`load_skill`).** Deferred until `skills/engineering/` grows large enough to justify it.
- **LLM-based conversation summarization.** Deferred until observation masking proves insufficient in practice.
- **Committing ledger files into the user's git repo.**
- **Desktop UI or CLI commands for browsing/editing the ledger.** (The plain file in app data can be edited manually if needed; a `pangu ledger` command can come later.)
- **OS-level sandboxing, subagents, or MCP integrations.**

## Anti-goals

- **Token bloat / context pollution:** Never inject multi-paragraph prose, raw diffs, or unbounded history into `task.system`.
- **Confirmation fatigue:** Never ask the user to approve or confirm ledger writes.
- **Extra LLM calls for bookkeeping or compaction:** Neither ledger updates nor observation masking may make a second model call in this version.
- **Silent data loss in run records:** `runs/*.jsonl` must always record the full, unmasked tool outputs even when older observations are masked in `Conversation`.

## Constraints

- Lives in existing crates: `crates/agent-runtime` (harness loop & masking) and `crates/pangu-cli` (ledger storage, bootstrap, prompt injection, and auto-recording).
- Reuses `pangu-cli/src/session.rs` conventions: repo root via `session::find_root`, local data dir via `session::data_dir()`, per-repo slug via `session::folder_slug(&root)`.
- Ledger read/write failures must never block or crash a `pangu` session (same fail-open rule as `runs/*.jsonl` in `harness.rs` and `session.rs`).
- Must stay compatible with any OpenAI-compatible provider behind `ChatModel` (no provider-specific caching or tool-result extensions).

## Design

### 1. Compact Project Ledger (`crates/pangu-cli`)

**User decisions:**
- Stored by Panguyuban (not inside the repo).
- Ultra-compact, low-token entries (`implemented:`, `fixed:`, `changed:`, etc.).
- Works for both initializing new projects and maintaining existing repos that lack changelogs.
- Updated automatically without asking the user for confirmation.

**Our calls (to verify):**

- **Storage path & format:** One plain-text file per repo at `<data_dir>/ledgers/<folder_slug>.log` (UTF-8, one entry per line, append-only):
  ```text
  implemented: JWT login endpoint and middleware
  fixed: race condition in token refresh
  changed: moved auth config to env vars
  ```
  Plain text (rather than SQLite JSON) makes it trivially inspectable/editable by hand if a user ever wants to prune or tweak an entry, and requires zero schema migrations.

- **Allowed tags & line length:** Each line is `<tag>: <summary>` where `<tag>` is one of `implemented`, `fixed`, `changed`, `init`, and `<summary>` is trimmed to a single line of at most 120 characters.

- **Injection budget & format:** At `pangu` startup (`repl::setup`), read the last **25** lines of the repo's ledger, capped at **1,500 characters** total (~350–400 tokens). If non-empty, append a `## Recent project history` section to `task.system`:
  ```markdown
  ## Recent project history (latest last)
  - implemented: JWT login endpoint and middleware
  - fixed: race condition in token refresh
  ```
  If empty (brand-new repo with no commits), omit the section completely.

- **One-time bootstrap for existing repos:** If `<data_dir>/ledgers/<folder_slug>.log` does not exist yet and `<root>/.git` exists, run `git -C <root> log -n 15 --reverse --no-merges --pretty=format:%s` (with a short timeout, ignoring errors). Map each commit subject to a compact line (e.g. `feat:`/`add` -> `implemented:`, `fix:` -> `fixed:`, otherwise `changed:`, stripping conventional-commit prefixes) and write the file. If git is unavailable or the repo has no commits, leave the ledger absent until the first delivered change.

- **Automatic updates (zero extra LLM calls):**
  - `system_prompt` includes one short instruction: when a turn completes a feature, fix, or meaningful code change, end the final reply with one or more `<ledger>tag: short summary</ledger>` lines (matching Panguyuban's existing `<prd>` / `<design>` / `<plan>` tag convention).
  - After `harness.run_turn` finishes a turn (`stopped.is_none()`), `repl.rs` extracts any `<ledger>...</ledger>` lines, strips them from the text printed to the user, validates/truncates them, and appends them to the ledger file.
  - **Deterministic fallback:** If the turn succeeded with at least one successful `write_file` or `edit_file` call (tracked via `TaskEvent::Step` in `repl.rs`) and the model emitted no `<ledger>` tags, append one fallback line: `changed: <first 80 chars of user prompt> (<up to 3 touched filenames>)`. Turns that only read/searched files do not write to the ledger.
  - **File size bound:** When appending, if the file exceeds 200 lines, trim it to the most recent 100 lines so it never grows unbounded on disk.

### 2. Deterministic Observation Masking (`crates/agent-runtime`)

**Our calls (to verify):**

- **Where it runs:** Inside `Harness::run_turn` in `crates/agent-runtime/src/harness.rs`, right before calling `self.chat.chat(messages, ...)`.
- **Policy:**
  - Keep the **last 6** `role: "tool"` messages verbatim (configurable constant/field on `Harness` or `Task`, defaulting to `6`).
  - For any older `role: "tool"` message whose `content` is longer than **400 characters**, replace its `content` in `Conversation.messages` with a compact 1-line placeholder:
    ```text
    [masked: <tool_name> <brief_target> — <original_chars> chars; call tool again if needed]
    ```
  - Never mask `role: "system"`, `role: "user"`, `role: "assistant"`, or short tool results (`<= 400` chars, such as refusals, short error messages, or small edits).
  - **Run record untouched:** `record.line(...)` continues to log the full `result.output` immediately after `self.call(&ws, call)`, before any future masking occurs.
- **No scratch-file offloading in this version:** Since `pangu` already has `read_file` / `search` / `list_files` and `runs/*.jsonl` stores full outputs, keeping masking purely in-memory avoids creating extra scratch files and path-permission edge cases. (If `run_command` outputs frequently exceed `cap_output`, scratch-file offloading can be added later as a small extension.)

## What's left to the builder

- Exact module layout inside `crates/pangu-cli` (e.g. a new `ledger.rs` module) and helper functions in `crates/agent-runtime/src/harness.rs`.
- Exact regex/string parsing for `<ledger>...</ledger>` tags and conventional-commit prefix normalization during git bootstrap.
- How `Harness` maps `tool_call_id` back to `(tool_name, brief_target)` when constructing the masked placeholder (e.g. scanning the preceding assistant `tool_calls` array or tracking a small parallel map inside `Conversation`).
- Unit tests covering ledger bootstrap, tag extraction + fallback, character/line caps, fail-open behavior, and observation masking (preserving recent N, short results, non-tool messages, and full JSONL run records).
