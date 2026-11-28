# Two Modes, Onboarding & Customizable Overview Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Developer and Non-Developer workspace modes, a 3-step first-launch onboarding flow, a customizable Overview (with a new Recent Prototypes card), and mode-aware hiding of developer chrome across Panguyuban Desktop.

**Architecture:** Introduce a pure, unit-tested state module (`workspace_mode.ts`) that defines mode presets, existing-user migration detection, and Overview widget preferences in `localStorage` alongside existing `features.ts`. Build a dedicated `Onboarding.tsx` component, extend `Overview.tsx` with a Customize popover and Recent Prototypes card, and wire mode gating into `Spaces.tsx` and `App.tsx` so Non-Developer mode hides all terminal, git, PR, and harness chrome and stops background terminal/space polling.

**Tech Stack:** React 18, TypeScript 5.6, Vite 5, Tauri 2 (frontend-only changes), Node `node:assert/strict` `.check.mjs` tests.

**Spec:** `docs/superpowers/specs/2026-11-28-two-modes-onboarding-design.md`

## Global Constraints

- Mode and Overview widget preferences live in `localStorage` (`panguyuban.mode`, `panguyuban.onboarded`, `panguyuban.overviewWidgets`); no Rust/SQLite schema changes.
- Non-Developer mode must never show `Spaces` (terminals), `Open in terminal`, `Checkout branch`, local repo/folder pickers, PR diffs, or `GitHub` / `Agent harness` Settings sections.
- Switching modes never deletes saved tokens, spaces layout, tickets, prototypes, or designs.
- Every onboarding setup step (Calendar, AI provider) is optional and skippable.
- All changes must pass `npm run build` (`tsc --noEmit && vite build`) in `apps/panguyuban-desktop` and all `node src/*.check.mjs` scripts.

## Review Focus

1. **Corrupt or unknown `localStorage` values** for `panguyuban.mode`, `panguyuban.onboarded`, or `panguyuban.overviewWidgets` fall back cleanly to safe defaults without throwing. *(Pinned in Task 1)*
2. **Existing users upgrading** (with `panguyuban.features` or `panguyuban.layout` in `localStorage`, or configured Plane/GitHub/Calendar in `DashboardPayload.config`, and no `panguyuban.onboarded` key) silently migrate to `"developer"` + `onboarded: true` instead of seeing onboarding. *(Pinned in Task 1)*
3. **Switching Developer → Non-Developer while on a dev-only section** (`terminal`, `git`, `agents`, `requests`, `memory`) resets `section` to `"overview"`, unmounts `<TerminalStages>`, and stops `useSpaces` polling while keeping `panguyuban.spaces` intact in `localStorage`. *(Pinned in Task 1 & Task 4)*
4. **All Overview widgets hidden or all underlying features OFF in Settings** renders a calm Overview empty state with "Customize overview" (plus "Open Settings" when all features are off), and the Customize popover marks off-in-Settings widgets disabled with `"Off in Settings"`. *(Pinned in Task 1 & Task 2)*
5. **Clicking "Run setup again" in Settings and then Cancel** exits onboarding without mutating the user's current mode, feature toggles, or Overview widgets. *(Pinned in Task 3 & Task 4)*

---

## File Structure

- **Create:** `apps/panguyuban-desktop/src/workspace_mode.ts` — Pure types, mode presets, migration detection, Overview widget registry/filtering, and `useWorkspaceMode` / `useOverviewWidgets` hooks.
- **Create:** `apps/panguyuban-desktop/src/workspace_mode.check.mjs` — Node unit tests for all pure logic in `workspace_mode.ts`.
- **Modify:** `apps/panguyuban-desktop/src/features.ts` — Export `applyFeatures(next: Record<FeatureKey, boolean>)` from `useFeatures()` so mode switching applies presets atomically.
- **Modify:** `apps/panguyuban-desktop/src/Overview.tsx` — Add Customize button + popover, Recent Prototypes card, mode-aware hiding of dev controls on Tickets card, and empty state.
- **Create:** `apps/panguyuban-desktop/src/Onboarding.tsx` — 3-step distraction-free onboarding view (mode choice, Overview widget picker, optional Calendar & AI provider setup), supporting both first-launch and re-run with Cancel.
- **Modify:** `apps/panguyuban-desktop/src/Spaces.tsx` — Add `enabled = true` parameter to `useSpaces(sessions, enabled)` to skip 5s `spaceStatus` polling and layout writes when disabled.
- **Modify:** `apps/panguyuban-desktop/src/App.tsx` — Wire onboarding, mode state, sidebar/terminal/ticket/settings gating, and Non-Developer Overview refresh/error handling.
- **Modify:** `apps/panguyuban-desktop/src/styles/app.css` — Styles for Onboarding view, Overview Customize popover, Recent Prototypes card, and Settings Mode switcher.

---

### Task 1: Workspace Mode, Presets, Migration & Overview Widget State

**Files:**
- Create: `apps/panguyuban-desktop/src/workspace_mode.ts`
- Create: `apps/panguyuban-desktop/src/workspace_mode.check.mjs`
- Modify: `apps/panguyuban-desktop/src/features.ts:44-57`

**Interfaces:**
- Consumes: `FeatureKey` from `./features`
- Produces (from `workspace_mode.ts`):
  - `export type WorkspaceMode = "developer" | "non-developer"`
  - `export type OverviewWidgetKey = "meetings" | "prototypes" | "tickets" | "agents" | "reviewPrs" | "mergePrs"`
  - `export type OverviewWidgetDef = { key: OverviewWidgetKey; label: string; feature: FeatureKey; devOnly?: boolean }`
  - `export const OVERVIEW_WIDGETS: OverviewWidgetDef[]`
  - `export function presetFeaturesForMode(mode: WorkspaceMode): Record<FeatureKey, boolean>`
  - `export function isFeatureAllowedInMode(key: FeatureKey, mode: WorkspaceMode): boolean`
  - `export function defaultOverviewWidgets(mode: WorkspaceMode): Record<OverviewWidgetKey, boolean>`
  - `export function availableOverviewWidgets(mode: WorkspaceMode): OverviewWidgetDef[]`
  - `export function visibleOverviewWidgets(mode: WorkspaceMode, features: Record<FeatureKey, boolean>, prefs: Record<OverviewWidgetKey, boolean>): OverviewWidgetKey[]`
  - `export function shouldAutoOnboard(signals: { onboardedRaw: string | null; hasStoredFeatures: boolean; hasStoredLayout: boolean; hasConfiguredWorkspace: boolean }): boolean`
  - `export function parseWorkspaceMode(raw: string | null): WorkspaceMode`
  - `export function parseOverviewWidgets(raw: string | null, mode: WorkspaceMode): Record<OverviewWidgetKey, boolean>`
  - `export function useWorkspaceMode(): { mode: WorkspaceMode; onboarded: boolean; setMode: (mode: WorkspaceMode) => void; completeOnboarding: (mode: WorkspaceMode) => void; markAutoOnboarded: () => void }`
  - `export function useOverviewWidgets(mode: WorkspaceMode): [Record<OverviewWidgetKey, boolean>, (key: OverviewWidgetKey, on: boolean) => void, (next: Record<OverviewWidgetKey, boolean>) => void]`
- Produces (from `features.ts`):
  - `useFeatures()` returns `[features, setFeature, applyFeatures]` where `applyFeatures: (next: Record<FeatureKey, boolean>) => void`.

- [ ] **Step 1: Write the failing test in `apps/panguyuban-desktop/src/workspace_mode.check.mjs`**

```js
import assert from "node:assert/strict";
import {
  availableOverviewWidgets,
  defaultOverviewWidgets,
  isFeatureAllowedInMode,
  parseOverviewWidgets,
  parseWorkspaceMode,
  presetFeaturesForMode,
  shouldAutoOnboard,
  visibleOverviewWidgets,
} from "./workspace_mode.ts";

// Mode presets match spec.
assert.deepEqual(presetFeaturesForMode("developer"), {
  tickets: true,
  prs: true,
  agents: true,
  meetings: true,
  prototypes: true,
  design: true,
  requests: true,
  memory: true,
});
assert.deepEqual(presetFeaturesForMode("non-developer"), {
  tickets: true,
  prs: false,
  agents: false,
  meetings: true,
  prototypes: true,
  design: true,
  requests: false,
  memory: false,
});

// Mode feature allowance.
assert.equal(isFeatureAllowedInMode("prs", "non-developer"), false);
assert.equal(isFeatureAllowedInMode("agents", "non-developer"), false);
assert.equal(isFeatureAllowedInMode("requests", "non-developer"), false);
assert.equal(isFeatureAllowedInMode("memory", "non-developer"), false);
assert.equal(isFeatureAllowedInMode("prototypes", "non-developer"), true);
assert.equal(isFeatureAllowedInMode("tickets", "non-developer"), true);
assert.equal(isFeatureAllowedInMode("prs", "developer"), true);

// Overview widgets per mode.
assert.deepEqual(
  availableOverviewWidgets("non-developer").map((w) => w.key),
  ["meetings", "prototypes", "tickets"]
);
assert.deepEqual(
  availableOverviewWidgets("developer").map((w) => w.key),
  ["meetings", "prototypes", "tickets", "agents", "reviewPrs", "mergePrs"]
);

// Visible widgets require mode allowance + feature ON + widget pref ON.
const nonDevFeatures = presetFeaturesForMode("non-developer");
const nonDevPrefs = defaultOverviewWidgets("non-developer");
assert.deepEqual(
  visibleOverviewWidgets("non-developer", nonDevFeatures, nonDevPrefs),
  ["meetings", "prototypes", "tickets"]
);
assert.deepEqual(
  visibleOverviewWidgets(
    "non-developer",
    { ...nonDevFeatures, tickets: false },
    { ...nonDevPrefs, prototypes: false }
  ),
  ["meetings"]
);
assert.deepEqual(
  visibleOverviewWidgets("non-developer", { ...nonDevFeatures, meetings: false, prototypes: false, tickets: false }, nonDevPrefs),
  []
);

// Existing-user auto-onboarding migration.
assert.equal(
  shouldAutoOnboard({ onboardedRaw: null, hasStoredFeatures: false, hasStoredLayout: false, hasConfiguredWorkspace: false }),
  false
);
assert.equal(
  shouldAutoOnboard({ onboardedRaw: null, hasStoredFeatures: true, hasStoredLayout: false, hasConfiguredWorkspace: false }),
  true
);
assert.equal(
  shouldAutoOnboard({ onboardedRaw: null, hasStoredFeatures: false, hasStoredLayout: true, hasConfiguredWorkspace: false }),
  true
);
assert.equal(
  shouldAutoOnboard({ onboardedRaw: null, hasStoredFeatures: false, hasStoredLayout: false, hasConfiguredWorkspace: true }),
  true
);
assert.equal(
  shouldAutoOnboard({ onboardedRaw: "true", hasStoredFeatures: false, hasStoredLayout: false, hasConfiguredWorkspace: false }),
  false
);

// Corrupt / unknown localStorage values fall back safely.
for (const bad of [null, "", "admin", "{}"]) {
  assert.equal(parseWorkspaceMode(bad), "developer");
}
assert.equal(parseWorkspaceMode("non-developer"), "non-developer");
assert.deepEqual(parseOverviewWidgets("{bad json", "non-developer"), defaultOverviewWidgets("non-developer"));
assert.deepEqual(
  parseOverviewWidgets(JSON.stringify({ meetings: false, agents: false }), "non-developer"),
  { ...defaultOverviewWidgets("non-developer"), meetings: false, agents: false }
);

console.log("workspace_mode: ok");
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node apps/panguyuban-desktop/src/workspace_mode.check.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `./workspace_mode.ts`.

- [ ] **Step 3: Implement `apps/panguyuban-desktop/src/workspace_mode.ts` and update `apps/panguyuban-desktop/src/features.ts`**

1. In `workspace_mode.ts`, implement all exported types, constants, pure functions, and `useWorkspaceMode` / `useOverviewWidgets` hooks using `localStorage` keys `panguyuban.mode`, `panguyuban.onboarded`, and `panguyuban.overviewWidgets`. Use `import type { FeatureKey } from "./features"` so Node can import `workspace_mode.ts` directly without bundling React.
   - Note: Keep `useWorkspaceMode` and `useOverviewWidgets` in `workspace_mode.ts` using `import { useState } from "react"`, OR if Node fails on `react` import during `.check.mjs`, put the pure logic in `workspace_mode.ts` (zero React import) and the two tiny React hooks in `features.ts` (or a `useWorkspaceMode` helper in `App.tsx`). Check with `node` right away!
2. In `features.ts`, update `useFeatures()` to also return `applyFeatures(next: Record<FeatureKey, boolean>)` which sets state and persists `JSON.stringify(next)` to `panguyuban.features`.

- [ ] **Step 4: Run test and typecheck to verify**

Run: `node apps/panguyuban-desktop/src/workspace_mode.check.mjs && cd apps/panguyuban-desktop && npm run build`
Expected: `workspace_mode: ok` and clean TypeScript + Vite build.

- [ ] **Step 5: Commit**

```bash
git add apps/panguyuban-desktop/src/workspace_mode.ts apps/panguyuban-desktop/src/workspace_mode.check.mjs apps/panguyuban-desktop/src/features.ts
git commit -m "desktop: add workspace mode presets, migration and overview widget state"
```

---

### Task 2: Customizable Overview, Recent Prototypes Card & Non-Developer Chrome Hiding

**Files:**
- Modify: `apps/panguyuban-desktop/src/Overview.tsx:19-154`
- Modify: `apps/panguyuban-desktop/src/styles/app.css`

**Interfaces:**
- Consumes: `WorkspaceMode`, `OverviewWidgetKey`, `availableOverviewWidgets`, `visibleOverviewWidgets` from `./workspace_mode`; `Project` from `./builder_flow`.
- Produces (`OverviewView` props in `Overview.tsx`):
  - Existing props plus:
    - `mode: WorkspaceMode`
    - `widgets: Record<OverviewWidgetKey, boolean>`
    - `onToggleWidget: (key: OverviewWidgetKey, on: boolean) => void`
    - `prototypes: Project[]`
    - `onOpenPrototype: (id: string) => void`
    - `onNewPrototype: () => void`
    - `onOpenSettings: () => void`

- [ ] **Step 1: Update `OverviewView` in `apps/panguyuban-desktop/src/Overview.tsx`**

Implement:
1. Compute `visible = new Set(visibleOverviewWidgets(props.mode, props.features, props.widgets))` and `modeWidgets = availableOverviewWidgets(props.mode)`.
2. Gate `useCalendar(visible.has("meetings"))`, meeting summary text, `<MeetingNow>`, and `<aside className="overview-rail">` on `visible.has("meetings")`.
3. Add a **Customize** button in `.pane-tools` (beside `props.refreshButton`) that toggles an inline `.overview-customize` popover listing `modeWidgets`. Each row has a `role="switch"` toggle:
   - Enabled when `props.features[w.feature]` is true, calling `props.onToggleWidget(w.key, !props.widgets[w.key])`.
   - Disabled when `props.features[w.feature]` is false, showing a subtle `"Off in Settings"` note.
4. Render the **Recent prototypes** card when `visible.has("prototypes")`:
   - Shows up to 5 items from `props.prototypes` (`p.name || "Untitled prototype"`, stage chip from `p.stage`), clicking calls `props.onOpenPrototype(p.id)`.
   - Includes a **New prototype** button (`onNewPrototype`) when empty (and as a subtle action in the card).
5. In the **My tickets in progress** card (`visible.has("tickets")`):
   - Only render `.ticket-terminal` (`FolderPicker`, related-folder chip, and `Open in terminal` button) when `props.mode === "developer"`.
6. Gate `Agents`, `Review requested`, and `Ready to merge` cards on `visible.has("agents")`, `visible.has("reviewPrs")`, and `visible.has("mergePrs")`.
7. When `visible.size === 0`, render a calm empty state card with a **Customize overview** button, plus an **Open Settings** button when every widget in `modeWidgets` has its underlying feature turned off.

- [ ] **Step 2: Add minimal styles in `apps/panguyuban-desktop/src/styles/app.css`**

Style `.overview-customize` popover (anchored under the Customize button in `.pane-tools`, using existing surface/border/radius tokens), `.overview-customize-row`, and `.overview-empty` using existing Panguyuban tokens.

- [ ] **Step 3: Verify build**

Run: `cd apps/panguyuban-desktop && npm run build`
Expected: Clean `tsc --noEmit && vite build` (note: if `App.tsx` call site doesn't pass new props yet, either make the new props temporarily optional or update `App.tsx` in Task 4 — make new props optional with sensible defaults in Task 2 so Task 2 builds cleanly standalone, then pass them in Task 4).

- [ ] **Step 4: Commit**

```bash
git add apps/panguyuban-desktop/src/Overview.tsx apps/panguyuban-desktop/src/styles/app.css
git commit -m "desktop: add customizable overview, prototypes card and non-dev ticket view"
```

---

### Task 3: First-Launch Onboarding Flow

**Files:**
- Create: `apps/panguyuban-desktop/src/Onboarding.tsx`
- Modify: `apps/panguyuban-desktop/src/styles/app.css`

**Interfaces:**
- Consumes: `WorkspaceMode`, `OverviewWidgetKey`, `availableOverviewWidgets`, `defaultOverviewWidgets` from `./workspace_mode`; `HarnessStatus` from `./api`; `Icon`, `Logo` from `./ui`.
- Produces (`OnboardingView` in `Onboarding.tsx`):
  ```ts
  export type OnboardingResult = {
    mode: WorkspaceMode;
    widgets: Record<OverviewWidgetKey, boolean>;
    calendarUrl: string;
  };
  export function OnboardingView(props: {
    initialMode?: WorkspaceMode;
    initialWidgets?: Record<OverviewWidgetKey, boolean>;
    initialCalendarUrl?: string;
    canCancel?: boolean;
    availableHarnesses: HarnessStatus[];
    hasSavedProvider: boolean;
    onImportCalendar: (file: File | undefined) => Promise<void>;
    onComplete: (result: OnboardingResult) => Promise<void> | void;
    onCancel?: () => void;
  }): React.JSX.Element
  ```

- [ ] **Step 1: Implement `apps/panguyuban-desktop/src/Onboarding.tsx`**

Build a distraction-free, centered 3-step onboarding card (no sidebar, uses existing tokens/buttons/switches):
- **Progress indicator:** Steps 1 / 2 / 3. When `canCancel` is true (re-run from Settings), show a **Cancel** button in the top-right that calls `props.onCancel?.()` without mutating any app state.
- **Step 1 — Choose how you work:**
  - Two selectable mode cards (`Developer` and `Non-Developer`) with clear plain-English descriptions matching the spec.
  - Picking a mode in first-launch updates draft `widgets` to `defaultOverviewWidgets(pickedMode)` (when re-running from Settings, changing mode also refreshes defaults for the newly picked mode, while keeping `initialWidgets` if the mode wasn't changed).
  - Footer: **Continue** (disabled until a mode is chosen).
- **Step 2 — Customize your Overview:**
  - Toggle list for `availableOverviewWidgets(draftMode)` with `role="switch"` controls.
  - Footer: **Back**, **Continue**.
- **Step 3 — Connect essentials (optional):**
  - **Calendar:** Explains macOS Calendar syncs automatically, plus optional iCal URL input (`type="url"` / `password` matching Settings) and `.ics` file input calling `props.onImportCalendar`.
  - **AI Provider (for Prototypes):** Displays concise status — e.g. detected local CLIs (`availableHarnesses.filter(h => h.installed)`) or saved provider count, with a note that providers can be added anytime in **Settings → Providers**.
  - Footer: **Back**, **Skip for now** (completes with `calendarUrl: ""`), **Get started** (completes with entered `calendarUrl`).

- [ ] **Step 2: Add styles in `apps/panguyuban-desktop/src/styles/app.css`**

Style `.onboarding-shell`, `.onboarding-card`, `.onboarding-modes` (2-column grid of selectable cards with active accent border), `.onboarding-steps` progress bar, and `.onboarding-footer`.

- [ ] **Step 3: Verify build**

Run: `cd apps/panguyuban-desktop && npm run build`
Expected: Clean `tsc --noEmit && vite build`.

- [ ] **Step 4: Commit**

```bash
git add apps/panguyuban-desktop/src/Onboarding.tsx apps/panguyuban-desktop/src/styles/app.css
git commit -m "desktop: add 3-step first-launch onboarding component"
```

---

### Task 4: Wire Modes, Onboarding, Terminal Lifecycle, Sync & Settings in `App.tsx` and `Spaces.tsx`

**Files:**
- Modify: `apps/panguyuban-desktop/src/Spaces.tsx:118-165`
- Modify: `apps/panguyuban-desktop/src/App.tsx`

**Interfaces:**
- Consumes: `workspace_mode.ts`, `Onboarding.tsx`, `Overview.tsx`, `features.ts`
- Modifies `useSpaces(sessions: AgentSession[], enabled = true)` in `Spaces.tsx`.

- [ ] **Step 1: Gate `useSpaces` polling and persistence in `apps/panguyuban-desktop/src/Spaces.tsx`**

Update `useSpaces(sessions: AgentSession[], enabled = true)`:
- In the `spaceStatus` polling `useEffect`, return early if `!enabled`.
- In the `localStorage.setItem(SAVED_KEY, ...)` `useEffect`, return early if `!enabled` so Non-Developer mode never overwrites saved Developer space state.

- [ ] **Step 2: Wire workspace mode, onboarding, chrome hiding, sync, and Settings in `apps/panguyuban-desktop/src/App.tsx`**

Make the following targeted updates in `App.tsx`:
1. **Mode & Overview widget hooks:**
   - Read/manage `mode`, `onboarded`, `rerunOnboarding` (`boolean`), and `[overviewWidgets, setOverviewWidget, applyOverviewWidgets]`.
   - Update `const [features, setFeature, applyFeatures] = useFeatures();`.
   - When `getDashboardState()` resolves, if `!onboarded` and `shouldAutoOnboard(...)` is true (checking `panguyuban.features`, `panguyuban.layout`, or configured `plane_workspace_slug` / `github_repo` / `has_calendar_url`), call `markAutoOnboarded()`.
2. **Mode switching helper (`switchMode(next: WorkspaceMode)`):**
   - Calls `setMode(next)`, `applyFeatures(presetFeaturesForMode(next))`, and if `next === "non-developer"` and `section` is `"terminal" | "git" | "agents" | "requests" | "memory"`, resets `section` to `"overview"`.
3. **Onboarding gate:**
   - When `(!onboarded && dataState !== "loading") || rerunOnboarding`, render `<OnboardingView ... />` as the full window view.
   - `onComplete` calls `completeOnboarding(result.mode)`, `applyFeatures(presetFeaturesForMode(result.mode))`, `applyOverviewWidgets(result.widgets)`, saves `calendarUrl` via `saveWorkspaceConfig` if non-empty, sets `rerunOnboarding(false)`, and sets `section("overview")`.
   - `onCancel` simply sets `rerunOnboarding(false)` without mutating anything.
4. **Developer-only gating (`const isDev = mode === "developer"`):**
   - `useSpaces(agents.sessions, isDev)`
   - Guard terminal keyboard shortcuts (`Cmd+D`, `Cmd+W` in `terminal`) on `isDev`.
   - Render `<SidebarSpaces ... />` and `<TerminalStages ... />` only when `isDev`.
   - In `useEffect` for hidden sections, also reset `section` to `"overview"` if `!isDev && section === "terminal"`.
   - In **Tickets detail view** (`section === "tickets" && activeTicket`): hide the linked-PR pill on `ticket-track`, the `Pull request` fact row, the `.ticket-folders` block, and the dev-only buttons (`Open in terminal`, `Copy context`, `Checkout branch`, `Open pull request(s)`) when `!isDev`.
5. **Overview props & Non-Developer Refresh/Error handling:**
   - Pass `mode`, `widgets={overviewWidgets}`, `onToggleWidget={setOverviewWidget}`, `prototypes={builder.projects}`, `onOpenPrototype={(id) => { builder.select(id); handleMenuSelect("builder"); }}`, `onNewPrototype={() => { builder.create(); handleMenuSelect("builder"); }}`, and `onOpenSettings={() => handleMenuSelect("settings")}` to `<OverviewView>`.
   - For `refreshButton` on Overview: in Developer mode keep `handleSyncProviders`; in Non-Developer mode, show `<PaneRefresh onRefresh={() => void handleRefresh("plane")} ... />` only when `features.tickets` is on, and omit `refreshButton` when `features.tickets` is off.
   - Ensure `dataState === "error"` from initial `getDashboardState` does not show GitHub-specific error copy when `!isDev`.
6. **Settings view:**
   - Add a **Workspace mode** `<section className="settings-section">` at the top of `.settings-page` with a two-button/card switcher (`Developer` / `Non-Developer`) calling `switchMode(...)` and a **Run setup again** button calling `setRerunOnboarding(true)`.
   - Filter `FEATURES` with `FEATURES.filter((f) => isFeatureAllowedInMode(f.key, mode))`.
   - Hide the **GitHub** section and `<HarnessSection />` when `!isDev`.

- [ ] **Step 3: Run all checks and build**

Run:
```bash
node apps/panguyuban-desktop/src/workspace_mode.check.mjs && \
node apps/panguyuban-desktop/src/ticket_folders.check.mjs && \
node apps/panguyuban-desktop/src/roster_data.check.mjs && \
cd apps/panguyuban-desktop && npm run build
```
Expected: All `.check.mjs` scripts print `: ok` and `tsc --noEmit && vite build` succeeds with zero errors.

- [ ] **Step 4: Commit**

```bash
git add apps/panguyuban-desktop/src/Spaces.tsx apps/panguyuban-desktop/src/App.tsx
git commit -m "desktop: wire developer and non-developer modes, onboarding and settings"
```
