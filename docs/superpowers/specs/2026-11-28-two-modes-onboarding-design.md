# Two Modes, Onboarding & Customizable Overview — Design

Date: 2026-11-28
Status: Draft (awaiting user approval)

## Intent & Why

Panguyuban is currently designed for software developers: embedded terminals (`Spaces`), GitHub pull requests, live coding agents, HTTP requests, and git branch shortcuts appear everywhere by default. When a non-developer (PM, designer, founder, ops) opens the app, that developer chrome is overwhelming.

This design covers **Stage 1** of making Panguyuban welcoming to both developers and non-developers:
1. A **first-launch onboarding flow** where new users choose **Developer** or **Non-Developer** mode, pick what appears on their Overview, and optionally connect essentials.
2. **Two workspace modes** (`developer` and `non-developer`) that control which sections, controls, and Settings appear—so non-developers get a calm, clutter-free workspace without losing anything for developers.
3. A **customizable Overview** so anyone can choose which widgets appear on their home screen.

**Stage 2 (separate follow-up project, out of scope here):** Ask about a project, gather data via MCP using Cloudflare's Code Mode pattern, and generate/save reports.

---

## Goals, Non-Goals & Anti-Goals

### Goals
- New users pick **Developer** or **Non-Developer** on first launch and land in a tailored workspace in under 30 seconds.
- Non-Developer mode feels calm and purposeful: no terminals, no pull requests, no git jargon, no CLI agent settings.
- Users can customize which widgets appear on **Overview** directly from the Overview screen.
- Users can switch modes anytime in **Settings** without losing any saved data, tokens, tickets, prototypes, or designs.
- Developer mode keeps 100% of today's functionality intact.

### Non-Goals (Stage 1)
- Ask & Reports view or MCP / Cloudflare Code Mode integration (deferred to Stage 2).
- Separate app binaries, user accounts, or cloud syncing of preferences.
- Changing how `state.db`, OS keychain storage, or Rust Tauri commands persist data (mode and Overview layout live in `localStorage`, matching existing `panguyuban.features` and `panguyuban.layout`).

### Anti-Goals
- **No dev leakage in Non-Developer mode:** Never show `Spaces` (terminals), `Open in terminal`, `Checkout branch`, local repo path pickers, PR diffs, or `pangu` CLI / harness flags in Non-Developer mode.
- **No dead-end onboarding:** Every setup step (Calendar link, AI provider) must be optional and skippable so users can explore the app immediately.
- **No destructive mode switching:** Switching from Developer to Non-Developer (or back) only changes visibility and active background polling—it never deletes tokens, spaces, or files.

---

## Mode Architecture

### Mode State & Migration
- Two modes: `"developer"` | `"non-developer"`.
- Persisted in `localStorage` (e.g., `panguyuban.mode` and `panguyuban.onboarded`).
- **Existing-user migration *(builder/designer call)*:** If the app launches and `panguyuban.onboarded` is not set, check whether this machine already has existing Panguyuban state (e.g., `panguyuban.features` or `panguyuban.layout` already in `localStorage`, or configured Plane/GitHub/Calendar settings from `getDashboardState`). If existing state is detected, default to `"developer"` and mark `onboarded = true` silently so existing users are not interrupted. Fresh installs with no prior state see the onboarding flow.

### Mode Presets & Feature Toggles
Modes build on top of the existing `useFeatures()` system (`apps/panguyuban-desktop/src/features.ts`):

| Capability | Developer default | Non-Developer default | Notes |
|---|---|---|---|
| **Overview** | Visible | Visible | Customizable widgets in both modes |
| **Meetings / Calendar** (`meetings`) | ON | ON | Controls Overview meeting banner + calendar rail |
| **Prototypes** (`prototypes`) | ON | ON | Guided prototype builder |
| **Design** (`design`) | ON | ON | Excalidraw / Mermaid board |
| **Tickets** (`tickets`) | ON | ON | Simplified in Non-Developer mode (no git/terminal actions) |
| **Pull requests** (`prs`) | ON | OFF (hidden) | Hidden in Non-Developer mode & Settings |
| **Agents** (`agents`) | ON | OFF (hidden) | Hidden in Non-Developer mode & Settings |
| **Requests** (`requests`) | ON | OFF (hidden) | Hidden in Non-Developer mode & Settings |
| **Memory** (`memory`) | ON | OFF (hidden) | Hidden in Non-Developer mode & Settings |
| **Spaces / Terminals** | Visible | Hidden | Not a `FeatureKey` today; gated directly by `mode === "developer"` |

- Switching modes in Settings applies the target mode's preset to `features` and resets the active section to `"overview"` if the currently open section is now hidden (e.g., switching from `"terminal"` or `"git"` to Non-Developer mode).
- Within a mode, users can still toggle that mode's available features on/off in Settings.

### Mode-Aware Chrome Hiding (Non-Developer Mode)
When `mode === "non-developer"`:
1. **Sidebar & Terminal Lifecycle:**
   - Hide `SidebarSpaces` completely.
   - *(My call)* Do not mount `<TerminalStages>` or run `useSpaces` 5-second git polling when `mode === "non-developer"` (matching Panguyuban's rule that disabled features stop running in the background). Saved space folders/tabs remain in `localStorage`, so switching back to Developer mode restores them cleanly.
   - Disable terminal-specific global keyboard shortcuts (e.g., split/close terminal pane).
   - Show only `Overview`, enabled non-dev sections (`Tickets`, `Prototypes`, `Design`), and `Settings`.
2. **Overview & Sync Behavior:**
   - Never render dev-only cards (`Agents`, `Review requested`, `Ready to merge`).
   - Inside `My tickets in progress`, hide the `FolderPicker`, related-folder chip, and `Open in terminal` button; clicking a ticket opens its detail view.
   - *(My call)* In Non-Developer mode, Overview's Refresh button syncs Plane only (`syncOne("sync_plane")`) when `tickets` is enabled, and is hidden when `tickets` is off. Sync errors or missing GitHub credentials must never block Overview, Prototypes, or Design or show GitHub error copy.
3. **Tickets detail view:**
   - Hide `Checkout branch`, folder/repo pickers, `Open in terminal`, and linked-PR merge/diff controls.
   - Keep ticket title, identifier, status track, description, and moving ticket state.
4. **Settings:**
   - Add a **Workspace mode** section at the top of Settings with a two-option switcher (`Developer` / `Non-Developer`) and a secondary button to **Run setup again** (re-opens onboarding).
   - Hide dev-only feature switches (`Pull requests`, `Agents`, `Requests`, `Memory`).
   - Hide dev-only Settings sections: **GitHub** and **Agent harness** (`HarnessSection`).
   - Keep: **Workspace mode**, **Features** (filtered to `Meetings`, `Prototypes`, `Design`, `Tickets`), **Appearance**, **Ticket tracker** (Plane), **AI Providers** (`ProvidersSection`, needed for Prototypes), and **Calendar**.

---

## Customizable Overview

### Overview Widgets
Overview renders only widgets that are **both** allowed by the current mode/feature flags **and** enabled in the user's Overview widget preferences (`localStorage`, e.g., `panguyuban.overviewWidgets`):

| Widget key | Title | Mode availability | Requires feature | Default (Dev) | Default (Non-Dev) |
|---|---|---|---|---|---|
| `meetings` | Meetings & calendar | Both | `meetings` | ON | ON |
| `prototypes` | Recent prototypes *(new card)* | Both | `prototypes` | ON | ON |
| `tickets` | My tickets in progress | Both | `tickets` | ON | ON |
| `agents` | Agents | Developer only | `agents` | ON | — |
| `reviewPrs` | Review requested | Developer only | `prs` | ON | — |
| `mergePrs` | Ready to merge | Developer only | `prs` | ON | — |

- **New "Recent prototypes" card *(designer call)*:** Shows up to 5 recent prototype projects from `useBuilder()` (title + current stage/status), clicking opens that prototype in `Prototypes`, plus a quick **New prototype** button when empty or in the card header. This gives Non-Developers an immediately useful workspace card even if they don't use Plane tickets.
- **Customize UI:** Add a **Customize** button in the Overview header (`pane-tools`, beside Refresh) that toggles a lightweight inline popover/panel listing the available widgets for the current mode with switches. Changes apply immediately. *(My call)* If a widget's underlying feature is turned OFF in Settings, show that widget switch as disabled with a subtle "Off in Settings" note so users understand why it's unavailable without accidentally re-enabling background polling.
- **Empty state:** If every Overview widget is turned off (or its underlying feature is off), show a calm empty state with a **Customize overview** button (and a link to **Settings** if all underlying features are off) so the screen is never blank.

---

## First-Launch Onboarding Flow

When `!onboarded`, render a full-window, distraction-free onboarding view (no sidebar, respecting the app's existing visual tokens and theme) with 3 short steps and a progress indicator:

1. **Step 1 — Choose how you work**
   - Two selectable mode cards:
     - **Developer** — Terminals, pull requests, coding agents, tickets, prototypes, and full settings.
     - **Non-Developer** — A calm workspace for meetings, prototypes, design, and tracking work—without terminals or git clutter.
   - Footer: **Continue** (disabled until a card is picked, or pre-selects none to encourage an active choice).
2. **Step 2 — Pick what you want on Overview**
   - Toggle list of the Overview widgets relevant to the chosen mode (pre-checked with that mode's defaults).
   - Footer: **Back**, **Continue**.
3. **Step 3 — Connect essentials (optional)**
   - **Calendar:** Explains macOS Calendar syncs automatically; offers an optional iCal URL input or `.ics` file import (reusing existing `saveWorkspaceConfig` / `importCalendar` flows).
   - **AI Provider:** Shows whether a local agent (`claude` / `agy`) or saved provider is already available for Prototypes, with a note that providers can be added anytime in **Settings → Providers**.
   - Footer: **Back**, **Skip for now**, **Get started**.

Completing or skipping Step 3 persists:
- `mode` (`developer` or `non-developer`)
- Mode's `features` preset (plus turning off `meetings` / `tickets` / `prototypes` only if the user explicitly toggled them off? *(designer call: Step 2 controls Overview widget visibility only, leaving sidebar features at the mode preset so users can still open Prototypes or Tickets from the sidebar)*)
- Selected `overviewWidgets`
- Any entered Calendar URL / imported `.ics`
- `onboarded = true`

Then transitions straight into **Overview**.

*(My call)* **Re-running setup from Settings:** Clicking **Run setup again** opens the same 3-step onboarding pre-filled with the user's current mode and Overview widget selections, with a **Cancel** button that exits without changing existing settings.

---

## What's Left to the Builder
- Exact file/module organization (e.g., `mode.ts` or extending `features.ts`, `Onboarding.tsx` component, CSS styling in `app.css` matching existing design tokens).
- Exact copy refinements and icons for the onboarding cards and Overview Customize popover.
- Unit checks (matching existing `*.check.mjs` pattern in `apps/panguyuban-desktop/src/`) for mode presets, existing-user migration detection, and Overview widget filtering.
