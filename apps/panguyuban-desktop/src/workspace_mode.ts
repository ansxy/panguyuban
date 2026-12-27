import type { FeatureKey } from "./features";

export type WorkspaceMode = "developer" | "non-developer";

export type OverviewWidgetKey =
  | "meetings"
  | "bots"
  | "prototypes"
  | "tickets"
  | "agents"
  | "runtime"
  | "reviewPrs"
  | "mergePrs";

export type OverviewWidgetDef = {
  key: OverviewWidgetKey;
  label: string;
  feature?: FeatureKey;
  devOnly?: boolean;
};

export const MODE_STORAGE_KEY = "panguyuban.mode";
export const ONBOARDED_STORAGE_KEY = "panguyuban.onboarded";
export const OVERVIEW_WIDGETS_STORAGE_KEY = "panguyuban.overviewWidgets";

const DEV_ONLY_FEATURES = new Set<FeatureKey>(["prs", "agents", "runtime", "requests", "memory", "servicemap"]);

export const OVERVIEW_WIDGETS: OverviewWidgetDef[] = [
  { key: "meetings", label: "Meetings & calendar", feature: "meetings" },
  { key: "bots", label: "Bots" },
  { key: "prototypes", label: "Recent prototypes", feature: "prototypes" },
  { key: "tickets", label: "My tickets in progress", feature: "tickets" },
  { key: "agents", label: "Agents", feature: "agents", devOnly: true },
  { key: "runtime", label: "Runtime", feature: "runtime", devOnly: true },
  { key: "reviewPrs", label: "Review requested", feature: "prs", devOnly: true },
  { key: "mergePrs", label: "Ready to merge", feature: "prs", devOnly: true },
];

export function presetFeaturesForMode(mode: WorkspaceMode): Record<FeatureKey, boolean> {
  const isDev = mode === "developer";
  return {
    tickets: true,
    prs: isDev,
    knowledge: true,
    agents: isDev,
    runtime: isDev,
    meetings: true,
    prototypes: true,
    design: true,
    requests: isDev,
    memory: isDev,
    servicemap: isDev,
    tools: true,
  };
}

export function isFeatureAllowedInMode(key: FeatureKey, mode: WorkspaceMode): boolean {
  return mode === "developer" || !DEV_ONLY_FEATURES.has(key);
}

export function availableOverviewWidgets(mode: WorkspaceMode): OverviewWidgetDef[] {
  return mode === "developer"
    ? OVERVIEW_WIDGETS
    : OVERVIEW_WIDGETS.filter((w) => !w.devOnly);
}

export function defaultOverviewWidgets(_mode: WorkspaceMode): Record<OverviewWidgetKey, boolean> {
  return {
    meetings: true,
    bots: true,
    prototypes: true,
    tickets: true,
    agents: true,
    runtime: true,
    reviewPrs: true,
    mergePrs: true,
  };
}

export function visibleOverviewWidgets(
  mode: WorkspaceMode,
  features: Record<FeatureKey, boolean>,
  prefs: Record<OverviewWidgetKey, boolean>
): OverviewWidgetKey[] {
  return availableOverviewWidgets(mode)
    .filter((w) => (w.feature ? features[w.feature] : true) && prefs[w.key] !== false)
    .map((w) => w.key);
}

export function shouldAutoOnboard(signals: {
  onboardedRaw: string | null;
  hasStoredFeatures: boolean;
  hasStoredLayout: boolean;
  hasConfiguredWorkspace: boolean;
}): boolean {
  if (signals.onboardedRaw !== null) return false;
  return signals.hasStoredFeatures || signals.hasStoredLayout || signals.hasConfiguredWorkspace;
}

export function parseWorkspaceMode(raw: string | null): WorkspaceMode {
  return raw === "non-developer" ? "non-developer" : "developer";
}

export function parseOverviewWidgets(
  raw: string | null,
  mode: WorkspaceMode
): Record<OverviewWidgetKey, boolean> {
  const defaults = defaultOverviewWidgets(mode);
  if (!raw) return defaults;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return defaults;
    const record = parsed as Partial<Record<OverviewWidgetKey, unknown>>;
    return Object.fromEntries(
      OVERVIEW_WIDGETS.map((w) => [
        w.key,
        typeof record[w.key] === "boolean" ? record[w.key] : defaults[w.key],
      ])
    ) as Record<OverviewWidgetKey, boolean>;
  } catch {
    return defaults;
  }
}
