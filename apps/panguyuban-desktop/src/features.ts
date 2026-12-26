import { useState } from "react";
import {
  MODE_STORAGE_KEY,
  ONBOARDED_STORAGE_KEY,
  OVERVIEW_WIDGETS_STORAGE_KEY,
  type OverviewWidgetKey,
  parseOverviewWidgets,
  parseWorkspaceMode,
  type WorkspaceMode,
} from "./workspace_mode";

export type FeatureKey = "tickets" | "prs" | "knowledge" | "agents" | "runtime" | "meetings" | "prototypes" | "design" | "requests" | "memory" | "tools" | "servicemap";

export const FEATURES: { key: FeatureKey; label: string; what: string; cost?: string }[] = [
  { key: "tickets", label: "Tickets", what: "Tickets from your tracker in the sidebar and on Overview." },
  { key: "prs", label: "Pull requests", what: "GitHub pull requests, reviews and merges." },
  { key: "knowledge", label: "Knowledge base", what: "Per-project markdown docs and notes scoped to each work project." },
  {
    key: "agents",
    label: "Agents",
    what: "Live Claude Code and Antigravity sessions.",
    cost: "Checks for sessions every 3 seconds.",
  },
  {
    key: "runtime",
    label: "Runtime",
    what: "Local Docker / OrbStack / Podman containers and active listening ports.",
    cost: "Checks containers and ports every 5 seconds while open.",
  },
  {
    key: "meetings",
    label: "Meetings",
    what: "Today's meetings and the calendar on Overview.",
    cost: "Syncs your calendar every 30 minutes.",
  },
  {
    key: "prototypes",
    label: "Prototypes",
    what: "The guided prototype builder.",
    cost: "Looks for installed agents when the app opens.",
  },
  { key: "design", label: "Design", what: "A board for prototype screens and diagrams." },
  { key: "requests", label: "Requests", what: "HTTP client for your endpoints." },
  { key: "servicemap", label: "Service map", what: "See how the projects in a folder connect." },
  { key: "memory", label: "Memory", what: "One note about you for every agent, and handoffs between them." },
  { key: "tools", label: "Tools", what: "Local offline utilities: JSON Prettier, Image to PDF, and Split PDF." },
];

const KEY = "panguyuban.features";

function load(): Record<FeatureKey, boolean> {
  let saved: Partial<Record<FeatureKey, unknown>> = {};
  try {
    saved = JSON.parse(localStorage.getItem(KEY) ?? "{}") ?? {};
  } catch {
    // storage unavailable or corrupt: everything on
  }
  // Unknown or missing keys stay on.
  return Object.fromEntries(FEATURES.map((f) => [f.key, saved[f.key] !== false])) as Record<FeatureKey, boolean>;
}

/** Which features are on (all, by default), remembered on this machine. */
export function useFeatures(): [
  Record<FeatureKey, boolean>,
  (key: FeatureKey, on: boolean) => void,
  (next: Record<FeatureKey, boolean>) => void,
] {
  const [features, setFeatures] = useState(load);
  function apply(next: Record<FeatureKey, boolean>) {
    setFeatures(next);
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      // storage unavailable: the choice lasts until the app closes
    }
  }
  function set(key: FeatureKey, on: boolean) {
    apply({ ...features, [key]: on });
  }
  return [features, set, apply];
}

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // storage unavailable: the choice lasts until the app closes
  }
}

/** Workspace mode (Developer vs. Non-Developer) and first-launch onboarding flag. */
export function useWorkspaceMode() {
  const [mode, setModeState] = useState<WorkspaceMode>(() =>
    parseWorkspaceMode(readStorage(MODE_STORAGE_KEY))
  );
  const [onboarded, setOnboarded] = useState<boolean>(
    () => readStorage(ONBOARDED_STORAGE_KEY) === "true"
  );

  function setMode(next: WorkspaceMode) {
    setModeState(next);
    writeStorage(MODE_STORAGE_KEY, next);
  }

  function completeOnboarding(next: WorkspaceMode) {
    setMode(next);
    setOnboarded(true);
    writeStorage(ONBOARDED_STORAGE_KEY, "true");
  }

  function markAutoOnboarded() {
    setOnboarded(true);
    writeStorage(ONBOARDED_STORAGE_KEY, "true");
  }

  return { mode, onboarded, setMode, completeOnboarding, markAutoOnboarded };
}

/** Which widgets appear on Overview, stored separately from global feature switches. */
export function useOverviewWidgets(
  mode: WorkspaceMode
): [
  Record<OverviewWidgetKey, boolean>,
  (key: OverviewWidgetKey, on: boolean) => void,
  (next: Record<OverviewWidgetKey, boolean>) => void,
] {
  const [widgets, setWidgets] = useState<Record<OverviewWidgetKey, boolean>>(() =>
    parseOverviewWidgets(readStorage(OVERVIEW_WIDGETS_STORAGE_KEY), mode)
  );

  function apply(next: Record<OverviewWidgetKey, boolean>) {
    setWidgets(next);
    writeStorage(OVERVIEW_WIDGETS_STORAGE_KEY, JSON.stringify(next));
  }

  function toggle(key: OverviewWidgetKey, on: boolean) {
    apply({ ...widgets, [key]: on });
  }

  return [widgets, toggle, apply];
}
