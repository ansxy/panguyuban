import type { FeatureKey } from "./features";
import type { IconName } from "./ui";
import { isFeatureAllowedInMode, type WorkspaceMode } from "./workspace_mode.ts";

export type SectionKey =
  | "overview"
  | "tickets"
  | "git"
  | "knowledge"
  | "agents"
  | "bots"
  | "runtime"
  | "builder"
  | "design"
  | "requests"
  | "servicemap"
  | "memory"
  | "tools"
  | "terminal"
  | "settings";

export type HubKey = "overview" | "work" | "knowledge" | "agents" | "studio" | "toolbox";

export type HubTabDef = {
  section: SectionKey;
  label: string;
  icon: IconName;
  feature?: FeatureKey;
  devOnly?: boolean;
};

export type HubDef = {
  key: HubKey;
  label: string;
  icon: IconName;
  tabs: HubTabDef[];
};

export type ResolvedHub = {
  key: HubKey;
  label: string;
  icon: IconName;
  tabs: HubTabDef[];
};

// Activity-bar order after Terminals (which is not a hub: it is always on screen).
export const NAV_HUBS: HubDef[] = [
  {
    key: "agents",
    label: "Agents",
    icon: "agents",
    tabs: [
      { section: "agents", label: "Sessions", icon: "agents", feature: "agents", devOnly: true },
      { section: "bots", label: "Bots", icon: "bots", devOnly: true },
      { section: "memory", label: "Memory", icon: "memory", feature: "memory", devOnly: true },
    ],
  },
  {
    key: "work",
    label: "Work",
    icon: "ticket",
    tabs: [
      { section: "tickets", label: "Tickets", icon: "ticket", feature: "tickets" },
      { section: "git", label: "Pull requests", icon: "pr", feature: "prs", devOnly: true },
    ],
  },
  {
    key: "overview",
    label: "Today",
    icon: "home",
    tabs: [{ section: "overview", label: "Today", icon: "home" }],
  },
  {
    key: "studio",
    label: "Studio",
    icon: "prototypes",
    tabs: [
      { section: "builder", label: "Prototypes", icon: "prototypes", feature: "prototypes" },
      { section: "design", label: "Design", icon: "design", feature: "design" },
    ],
  },
  {
    key: "toolbox",
    label: "Toolbox",
    icon: "tools",
    tabs: [
      { section: "runtime", label: "Runtime", icon: "runtime", feature: "runtime", devOnly: true },
      { section: "requests", label: "Requests", icon: "requests", feature: "requests", devOnly: true },
      { section: "servicemap", label: "Service map", icon: "map", feature: "servicemap", devOnly: true },
      { section: "tools", label: "Utilities", icon: "tools", feature: "tools" },
    ],
  },
  {
    key: "knowledge",
    label: "Knowledge",
    icon: "knowledge",
    tabs: [{ section: "knowledge", label: "Knowledge", icon: "knowledge", feature: "knowledge" }],
  },
];

export function isTabVisible(
  tab: HubTabDef,
  mode: WorkspaceMode,
  features: Record<FeatureKey, boolean>
): boolean {
  if (tab.devOnly && mode !== "developer") return false;
  if (tab.feature && (!features[tab.feature] || !isFeatureAllowedInMode(tab.feature, mode))) {
    return false;
  }
  return true;
}

/**
 * Returns the hubs that have at least one visible tab.
 * When a multi-tab hub only has a single visible tab (e.g. non-developer mode
 * or when features are toggled off), the sidebar uses that tab's label & icon
 * directly so there is no redundant wrapper label.
 */
export function visibleHubs(
  mode: WorkspaceMode,
  features: Record<FeatureKey, boolean>
): ResolvedHub[] {
  const result: ResolvedHub[] = [];
  for (const hub of NAV_HUBS) {
    const tabs = hub.tabs.filter((t) => isTabVisible(t, mode, features));
    if (tabs.length === 0) continue;
    const single = tabs.length === 1 ? tabs[0] : null;
    result.push({
      key: hub.key,
      label: single ? single.label : hub.label,
      icon: single ? single.icon : hub.icon,
      tabs,
    });
  }
  return result;
}

/** Finds which hub owns a given leaf section, or null for terminal / settings. */
export function hubForSection(section: SectionKey): HubKey | null {
  for (const hub of NAV_HUBS) {
    if (hub.tabs.some((t) => t.section === section)) return hub.key;
  }
  return null;
}

/** Picks the section to open when clicking a hub in the sidebar. */
export function resolveHubTarget(
  hub: ResolvedHub,
  lastTabByHub: Partial<Record<HubKey, SectionKey>>
): SectionKey {
  const remembered = lastTabByHub[hub.key];
  if (remembered && hub.tabs.some((t) => t.section === remembered)) {
    return remembered;
  }
  return hub.tabs[0].section;
}

/** Where the app opens: the terminals in Developer mode (they need a shell), Today otherwise. */
export function landingSection(mode: WorkspaceMode): SectionKey {
  return mode === "developer" ? "terminal" : "overview";
}
