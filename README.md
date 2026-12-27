# Panguyuban

A desktop workspace for the day-to-day of shipping software: your meetings,
Plane tickets, GitHub pull requests, coding agents, scheduled bots, terminals,
HTTP requests, local containers and prototypes in one window.

Built with Tauri 2 (Rust) and React.

![Panguyuban Overview](docs/screenshots/overview.png)

## Features

### Overview

The home page pulls what needs your attention into one view:

- **Meetings and calendar:** the meeting on now (or up next) with a one-click **Join** button, a month calendar, and the selected day's agenda. Reads from the macOS **Calendar** app (Google Workspace, Exchange, iCloud) and, on any OS, from a private **iCal link** or an imported **.ics file** (recurring meetings included).
- **Live dashboard cards:** counts and quick lists for **Bots**, **Agents**, **Runtime**, **Review requested**, **Ready to merge**, **My tickets in progress** (with a project folder picker and **Open in terminal**), and **Recent prototypes**.
- **Customizable layout:** click **Customize** to show or hide individual widgets.

### Work

#### Tickets

Your Plane.so tickets (cloud or self-hosted), filterable by **Mine**, **Todo**, **In progress**, **All**, and keyword search.

- Change ticket status inline and open the issue in your browser.
- Assign one or more **project folders** per ticket (with a default base folder remembered).
- **Open in terminal**, **Copy context**, **Checkout branch**, or jump straight to the linked pull request.

![Tickets](docs/screenshots/tickets.png)

#### Pull requests

GitHub pull requests grouped into **To review**, **Mine**, **Ready**, and **All**, with branch/number filtering.

- Shows review state, CI check counts, merge conflicts, line deltas, linked ticket, and an inline unified diff.
- **Approve**, **Merge** (which also closes the linked ticket), **Review with agent**, or **Checkout branch** directly from the detail pane.

![Pull requests](docs/screenshots/pull-requests.png)

### Spaces

Embedded terminals running your login shell (`xterm.js`), pinned in the sidebar by folder with each folder's current git branch and ahead/behind count.

- **Tabs and split panes:** split horizontally or vertically, drag panes to rearrange them, and drag workspace sections into split panes for multi-view layouts.
- **Clickable links:** open web URLs, `file://` links, and local file or folder paths directly from terminal output.
- **Files and Changes panels:** browse repository files or inspect uncommitted changes (unified diff) beside your terminals.
- **Saved layouts:** terminal spaces and pane layouts are restored between launches.
- **Persistent terminals:** when [tmux](https://github.com/tmux/tmux) is installed, terminals run inside it, so agents keep running if the app quits or crashes and panes reattach on relaunch. Closing a pane ends its session. The mouse wheel scrolls tmux history, dragging selects and copies (macOS), and Shift+drag makes a plain selection. Without tmux, the old behavior applies: layouts are restored and agents are resumed with their resume command.
- **Shortcuts:** `⌘T` new tab, `⌘D` split right, `⇧⌘D` split down, `⌘W` close focused pane (without closing the window).

![Spaces](docs/screenshots/spaces.png)

### Agents

#### Sessions, Teams & Roster

- **Sessions:** live Claude Code and Antigravity sessions on this machine, grouped by *Needs you*, *Working*, and *Idle*, with nested subagent tracking. **Jump to terminal**, **Open folder**, **Hand off**, **Copy resume command**, or **End session**.
- **Usage and quotas:** live token usage and quota meters (5-hour, today, and week windows) in the footer and detail pane.
- **Teams:** multi-role PRD review runs (*Engineer*, *UX*, *QA*, *Contrarian*, and *Leader*) with a live status and flow view.
- **Roster:** define reusable specialist agents (slug, trigger, model tier, tool access, and instructions) and sync them to your installed agents' directories.

![Agents](docs/screenshots/agents.png)

#### Bots

Scheduled and on-demand agent runs powered by Claude Code or Antigravity.

- Run manually (**Run now**), stop an active run, **Open in terminal**, or schedule with cron expressions (using presets or custom cron syntax).
- Configure working directory, model, permission mode (`read_only`, `auto`, `bypass`), timeout, specialty/task prompts, discovered skills/plugins/MCPs, and optional handoff or delegation to a roster agent or another bot.
- Inspect run history with trigger type (`cron`, `manual`, `handoff`), duration, status, and output logs.

![Bots](docs/screenshots/bots.png)

#### Memory

- **Shared note:** keep one "About you" note synced into a managed block inside each agent's instruction file (Claude Code, Antigravity, Codex, Hermes) without overwriting the rest of the file, with per-target sync status and remove actions.
- **Handoffs:** write structured handoffs (task, done so far, decisions, next step, plus optional git branch and changed files) to continue work in another agent session.

![Memory](docs/screenshots/memory.png)

### Studio

#### Prototypes

A guided builder that helps take an idea from notes to a working prototype:

- Start from a short description, import an existing PRD/notes, or let an agent interview you one question at a time.
- Generates a PRD, optionally runs a multi-role **Team review**, and builds an interactive HTML prototype.
- Hand the result off to engineering or build it step by step using Panguyuban's own agent and any provider saved in Settings.

![Prototypes](docs/screenshots/prototypes.png)

#### Design

An Excalidraw-based board for prototype screens and architecture diagrams.

- Switch between **Draw on screens** (annotate directly over embedded prototype steps) and **Try screens** (interact with the live prototype).
- Paste **Mermaid** diagrams and insert them as editable shapes on the canvas.

![Design](docs/screenshots/design.png)

### Toolbox

#### Runtime

Live local container and port manager (polled every 5 seconds while open).

- **Containers:** detects Docker, OrbStack, and Podman; filter by *All*, *Running*, or *Stopped*; **Start**, **Stop**, **Restart**, or open exposed ports in your browser.
- **Ports:** lists active listening TCP ports with PID, command, working directory, CPU/memory usage, uptime, and a one-click process stop/kill action.

![Runtime](docs/screenshots/runtime.png)

#### Requests

A git-backed HTTP client workbench (default workspace: `~/Documents/Panguyuban/Requests`).

- **Collections and import:** organize requests into collections and nested folders, import **Postman v2.1** collections, open multiple saved or scratch tabs, toggle vertical/horizontal split layouts, resize panes, and copy requests as **cURL**.
- **Requests:** query params, path params, headers, auth inheritance (`inherit`, `none`, `bearer`, `basic`, `apikey`), request bodies (`raw` JSON/XML/text, `urlencoded`, `formdata` with file uploads, `graphql`), request cancellation, and automatic gzip/brotli decompression.
- **Environments:** global and per-environment `{{variable}}` resolution, secret redaction, color tags, and protected environment flags.
- **Responses:** syntax-highlighted JSON viewer, response search, saved examples, response diffing, and extract-to-environment.
- **Shortcuts:** `⌘↵` send request, `⌘K` quick jump, `⌘S` save, `⌘W` close tab, `⌘F` search response, `/` filter sidebar tree.

![Requests](docs/screenshots/requests.png)

#### Service map

Shows how the projects in one folder connect. Choose the folder that contains your repos, and it reads the code (TypeScript, JavaScript, Go and Python) and draws an arrow for every HTTP call and event between them.

- **Map:** solid arrows are HTTP calls, dotted arrows are events, dashed boxes are systems outside the folder. Click a project or an arrow to see the endpoints, calls and topics behind it, and click any of those to open the file at its line.
- **Search:** find a function, endpoint or topic across every project, then see where it is defined, who calls it, and who publishes or subscribes.
- **Mapping:** when a base URL variable has no known project, pick the project it points to. You can also draw links by hand, leave folders out, and add **code patterns** for your own HTTP or event helpers. A pattern looks like the code it finds, and **Test** shows its matches before you save:

  | Finds | Pattern |
  | --- | --- |
  | an HTTP call | `this.call($PATH, $$$)` |
  | the base URL a client uses | `super(process.env.$TARGET, $$$)` |
  | an endpoint | `this.addRoute($METHOD, $PATH, $$$)` |
  | an event being published | `this.bus.publish(TOPICS.$TOPIC, $$$)` |

- **Sharing:** the mapping is one file, `.panguyuban/service-map.json` in the folder you chose. Copy or commit it and a teammate gets the same map.
- **Private:** the scan runs on your machine, makes no network calls and never opens `.env` files. A connection it cannot work out is listed, not guessed.

Express-style routes, NestJS decorators, `fetch` and `axios` work without any mapping.

![Service map](docs/screenshots/service-map.png)

#### Utilities

Local, offline tools that run entirely on your machine:

- **JSON Prettier:** format, minify, validate, sort keys, and open or save `.json` files.
- **Image to PDF:** combine images into a single PDF document.
- **Split PDF:** extract specific pages or split page ranges.

![Utilities](docs/screenshots/utilities.png)

### Workspace modes, themes & settings

- **Onboarding and workspace modes:** pick **Developer** (full workspace with Spaces, Pull requests, Agents, Runtime, Requests, Service map, and Memory) or **Non-Developer** (calm workspace with Overview, Meetings, Tickets, Prototypes, Design, and Utilities) on first launch, and switch anytime in Settings.
- **Feature toggles:** switch individual sections and background pollers on or off in **Settings → Features**.
- **Appearance:** 5 built-in colour themes — *Console* (default), *Dracula*, *Gruvbox*, *Nord*, and *Tokyo Night* — with synchronized terminal palettes.
- **Providers:** add OpenAI-compatible providers (OpenRouter, a Claude API key, or local servers) with API keys stored in the system keychain.
- **Agent harness:** **Settings → Agent harness** controls what Panguyuban's agent and `pangu` may do (enabled tools, checks, and step/time limits). The skill library defines the maximum allowed; Settings can only turn things off or lower the limits.
- **Morning check:** optional daily scheduled Node.js vulnerability check using Claude Code or Antigravity.

## Platform support

Panguyuban is developed and tested on **macOS**. It is written to build on Linux and
Windows too, but those are not tested yet, and a few parts are macOS-only today:

| | macOS | Linux | Windows |
|---|---|---|---|
| Tested | yes | not yet | not yet |
| Meetings and calendar | Calendar app (macOS 14+), iCal link, .ics file | iCal link, .ics file | iCal link, .ics file |
| Tokens kept between launches | Keychain | not yet (no Linux keyring enabled) | Credential Manager |
| Terminals | yes | yes | not yet (expects a Unix shell) |
| Installable app bundle | `Panguyuban.app` | run from source | run from source (needs an `.ico` icon first) |
| `pangu` terminal command | yes | should build | no |

## Requirements

- Rust (stable) via [rustup](https://rustup.rs)
- Node.js 18 or newer, with npm
- The [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for your system:
  - **macOS:** Xcode Command Line Tools (`xcode-select --install`)
  - **Linux:** WebKitGTK and build tools. On Debian / Ubuntu:
    `sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev`
  - **Windows:** Microsoft C++ Build Tools and WebView2 (already on Windows 10 and 11)
- Optional, for each feature:
  - **GitHub:** the [`gh` CLI](https://cli.github.com), signed in with `gh auth login`, or a personal access token in Settings
  - **Plane:** a Plane API token (Plane → Profile settings → Personal access tokens)
  - **Meetings:** your calendar's private iCal link (Google Calendar: Settings → your calendar →
    Secret address in iCal format; Outlook: Publish calendar → ICS link), or on macOS your
    work calendar added to the Calendar app (System Settings → Internet Accounts)
  - **Agents and Bots:** [Claude Code](https://claude.com/claude-code) (`claude`) or Antigravity (`agy`) on your `PATH`
  - **Runtime:** Docker, OrbStack, or Podman for container management
  - **Prototypes and `pangu`:** `claude` or `agy` on your `PATH`, or an OpenAI-compatible
    provider (OpenRouter, a Claude API key, a local server) added in Settings → Providers.
    Building a prototype step by step and the `pangu` agent need a provider whose model
    supports tool calling.

## Install

```sh
git clone https://github.com/ansxy/panguyuban.git
cd panguyuban/apps/panguyuban-desktop
npm install
```

**macOS:** build the app and copy it into Applications.

```sh
npm run desktop:build
cp -R ../../target/release/bundle/macos/Panguyuban.app /Applications/
open /Applications/Panguyuban.app
```

**Linux and Windows:** run it from source (see [Platform support](#platform-support)).

```sh
npm run desktop
```

The first build compiles all the Rust dependencies and takes a few minutes.

### First run

1. **Onboarding:** pick your workspace mode (*Developer* or *Non-Developer*), choose which
   Overview widgets to show, and optionally add a calendar link or `.ics` file.
2. **Settings:** enter your Plane URL, workspace slug, project and API token, and
   optionally a GitHub repo (`owner/repo`; leave it empty to see all your PRs) and your
   local repo path. Tokens go into the system keychain, never into files.
3. **GitHub:** if `gh auth login` is done, nothing else is needed.
4. **Calendar:** paste your calendar's iCal link in Settings → Calendar, or import an `.ics`
   file there (a snapshot: import again to pick up changes). On macOS the Calendar app is
   read too: the first time the Overview opens, macOS asks for Calendar access. Allow it, or
   turn it back on later in System Settings → Privacy & Security → Calendars.

### Where things are stored

- Settings, synced tickets / PRs, memory, handoffs and roster: `state.db` in the `panguyuban`
  folder of your local app data (macOS `~/Library/Application Support`, Linux `~/.local/share`,
  Windows `%LOCALAPPDATA%`)
- Tokens, provider keys and the iCal link: the system keychain, service `com.ansar.panguyuban`
- An imported `.ics` file: a copy next to `state.db`
- Prototypes and their PRDs: `Panguyuban` in your Documents folder. A prototype built step
  by step lives in its `app/index.html`, with a record of every agent run in
  `.panguyuban/runs/`
- Requests collections (git-backed): `~/Documents/Panguyuban/Requests` by default (configurable
  in the Requests sidebar)
- Service map: your mapping in `.panguyuban/service-map.json` inside the folder you chose. What the
  scan read (project, function, endpoint and topic names, and where they are) is kept in `service-map/`
  next to `state.db`
- `pangu` run records: `runs/` next to `state.db`
- Window layout, theme, mode, feature toggles and per-ticket project picks: the app's local storage

## Install with an agent

Paste this into Claude Code (or another coding agent) from any folder. It installs
Panguyuban and stops to ask you for anything secret.

```text
Install the Panguyuban desktop app on this computer.

1. Find out the operating system and version. Panguyuban is tested on macOS;
   on Linux or Windows, tell me it is untested there and what is missing
   (see "Platform support" in the README), then continue.
2. Check the requirements and install what is missing:
   - Rust stable (`rustc --version`, else install with rustup).
   - Node.js 18+ and npm (`node --version`).
   - The Tauri prerequisites for this system
     (https://v2.tauri.app/start/prerequisites/). On macOS that is the Xcode
     Command Line Tools (`xcode-select -p`, else `xcode-select --install` and
     wait for me to finish the installer).
   Ask me before installing anything with sudo or an installer window.
3. Clone https://github.com/ansxy/panguyuban.git into ~/project/panguyuban,
   or use it if it is already there.
4. In apps/panguyuban-desktop run `npm install`.
5. macOS: run `npm run desktop:build`, copy
   target/release/bundle/macos/Panguyuban.app (at the repository root) to
   /Applications and open it.
   Linux or Windows: run `npm run desktop` to start it from source.
   If a build fails, show me the error and fix it before going on.
6. Check the optional tools and tell me which features each enables, without
   installing them unless I say so: `gh auth status` (GitHub), `claude` and
   `agy` on the PATH (Agents, Bots and Prototypes), and `docker` / `podman`
   (Runtime).
7. Finish with a short summary: what you installed, how to start the app, and
   what I still have to do myself (Plane token in Settings, `gh auth login`,
   the calendar's iCal link in Settings, allowing Calendar access on macOS).

Never type, paste or store a token or password for me; I enter those in the
app's Settings. Do not change system settings.
```

## The `pangu` command

`pangu` runs an agent from any terminal, inside the folder you start it in (the git
repository root, or the folder itself outside a repository). macOS and Linux only.

Install it from the app: **Settings → Agent harness → Install pangu command**. This
links the copy inside the app into `/opt/homebrew/bin` or `/usr/local/bin`.

- `pangu` starts Panguyuban's own agent loop, using a provider saved in Settings →
  Providers. Pick another with `pangu --provider <name> --model <id>`; the last choice
  that worked is remembered. Before each command it asks: `y` allow once, `a` always in
  this folder, `n` deny. `pangu allow "<command>"` always allows one ahead of time.
  Ctrl-C stops the current turn; a second Ctrl-C quits.
- `pangu claude [args]` starts Claude Code with Panguyuban's skills and guard rails. The
  guard rails block writes outside the folder or into `.git`, tools switched off in
  Settings → Agent harness, and writes or commands past the step limit. Everything else
  is left to Claude Code. Shell commands are not checked: a command you allow in Claude
  Code's own prompt can still write anywhere.

On macOS the first `pangu` run asks for access to the provider key in the keychain.
Choose **Always Allow** so it does not ask again.

Each run is recorded, one JSON line per step, in `runs/<folder>/<session>.jsonl` next to
`state.db`.

Planned:

- `pangu agy` and `pangu hermes`: the same skills and guard rails for Antigravity and Hermes.
- Checking shell commands in `pangu claude` through Claude Code's command sandbox.
- Masking personal identifiers (ID, member and card numbers, phone numbers, emails) before
  anything reaches the model, and putting the real values back when the agent writes a
  file or runs a query.

## Development

```sh
cd apps/panguyuban-desktop
npm run dev            # browser preview at http://localhost:1420 (empty state, no backend)
npm run desktop        # the real app, with hot reload
npm run build          # type check + frontend build
cargo test             # Rust tests (from the repository root)
```

Outside the desktop app (the browser preview), there is no Rust backend so data starts empty.

`npm run desktop` and `npm run desktop:build` build `pangu` first
(`scripts/build-pangu.sh`) so the app can bundle it. A plain `cargo build` uses a
placeholder in its place.

## Repository layout

```
apps/panguyuban-desktop/
  src/                 React UI (Overview, Agents, Bots, Memory, Roster, Builder, Design,
                       Spaces, Runtime, Requests, Tools, Onboarding, ...)
  src-tauri/           Tauri shell and commands (calendar, terminals, agents, bots, memory,
                       roster, builder, runtime, http, requests_store, morning_check, ...)
crates/
  panguyuban-core/     models, provider traits, SQLite store, workflows
  provider-plane/      Plane.so adapter
  provider-github/     GitHub adapter
  agent-runtime/       the agent harness (loop, tools, checks, policy) and the Claude Code /
                       Antigravity runners
  provider-openai/     OpenAI-compatible provider shared by the app and pangu
  pangu-cli/           the pangu terminal command
skills/                skill library the agents follow, and the registry of what each may do
scripts/               build helpers (build-pangu.sh)
docs/
  screenshots/         README screenshots
  superpowers/         design specs and implementation plans
```

## License

MIT
