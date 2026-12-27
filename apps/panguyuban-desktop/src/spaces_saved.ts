import type { AgentSession } from "./api";
import type { SectionKey } from "./nav_hubs";

/** Any workspace section that can be placed inside a Space split pane. */
export type SpaceViewSection = Exclude<SectionKey, "terminal" | "settings">;

export const SPACE_VIEW_SECTIONS = new Set<SpaceViewSection>([
  "overview",
  "tickets",
  "git",
  "knowledge",
  "agents",
  "bots",
  "runtime",
  "builder",
  "design",
  "requests",
  "memory",
  "servicemap",
  "tools",
]);

export function isSpaceViewSection(value: unknown): value is SpaceViewSection {
  return typeof value === "string" && SPACE_VIEW_SECTIONS.has(value as SpaceViewSection);
}

/** A terminal leaf (omitted `kind` stays compatible with earlier saved spaces). */
export type TerminalLeaf = { pane: string; kind?: "terminal"; cwd: string; run?: string; session?: string };
/** An embedded Panguyuban section leaf inside a Space split. */
export type ViewLeaf = { pane: string; kind: "view"; section: SpaceViewSection };
/** A tab's panes: a leaf is one terminal or embedded view, a split divides its box (`ratio` to `a`, half by default). */
export type PaneLeaf = TerminalLeaf | ViewLeaf;
export type PaneSplit = { dir: "row" | "col"; a: PaneNode; b: PaneNode; ratio?: number };
export type PaneNode = PaneLeaf | PaneSplit;
export type TermTab = { id: string; root: PaneNode; focused: string };
/** A space is a set of tabs, named after the folder its terminal is in. */
export type Space = { id: string; tabs: TermTab[]; activeTab: string };

export type DropEdge = "left" | "right" | "top" | "bottom";

export function isViewLeaf(leaf: PaneLeaf): leaf is ViewLeaf {
  return leaf.kind === "view";
}

export function mapPane(node: PaneNode, id: string, f: (leaf: PaneLeaf) => PaneNode | null): PaneNode | null {
  if ("pane" in node) return node.pane === id ? f(node) : node;
  const a = mapPane(node.a, id, f);
  const b = mapPane(node.b, id, f);
  if (!a || !b) return a ?? b;
  return { ...node, a, b };
}

export function findLeaf(node: PaneNode, id: string): PaneLeaf | undefined {
  if ("pane" in node) return node.pane === id ? node : undefined;
  return findLeaf(node.a, id) ?? findLeaf(node.b, id);
}

export function firstPane(node: PaneNode): string {
  return "pane" in node ? node.pane : firstPane(node.a);
}

export function firstTerminalLeaf(node: PaneNode): TerminalLeaf | undefined {
  if ("pane" in node) return isViewLeaf(node) ? undefined : node;
  return firstTerminalLeaf(node.a) ?? firstTerminalLeaf(node.b);
}

export function paneIds(node: PaneNode): string[] {
  return "pane" in node ? [node.pane] : [...paneIds(node.a), ...paneIds(node.b)];
}

export function viewSectionsIn(node: PaneNode): SpaceViewSection[] {
  if ("pane" in node) return isViewLeaf(node) ? [node.section] : [];
  return [...viewSectionsIn(node.a), ...viewSectionsIn(node.b)];
}

/** Splits `targetPaneId` evenly (50/50) along `edge`, placing `incoming` on that side. */
export function splitLeafAtEdge(root: PaneNode, targetPaneId: string, incoming: PaneLeaf, edge: DropEdge): PaneNode {
  const dir: "row" | "col" = edge === "left" || edge === "right" ? "row" : "col";
  const before = edge === "left" || edge === "top";
  return (
    mapPane(root, targetPaneId, (leaf) => (before ? { dir, a: incoming, b: leaf } : { dir, a: leaf, b: incoming })) ??
    root
  );
}

/** Moves an existing leaf inside `root` onto `targetPaneId`'s `edge` without changing its `pane` id. */
export function moveLeafToEdge(root: PaneNode, sourcePaneId: string, targetPaneId: string, edge: DropEdge): PaneNode {
  if (sourcePaneId === targetPaneId) return root;
  const source = findLeaf(root, sourcePaneId);
  if (!source || !findLeaf(root, targetPaneId)) return root;
  const withoutSource = mapPane(root, sourcePaneId, () => null);
  if (!withoutSource) return root;
  return splitLeafAtEdge(withoutSource, targetPaneId, source, edge);
}

/** Picks which edge of a box a pointer is closest to (normalized so tall/wide panes feel balanced). */
export function computeDropEdge(
  rect: { left: number; top: number; width: number; height: number },
  clientX: number,
  clientY: number
): DropEdge {
  if (rect.width <= 0 || rect.height <= 0) return "right";
  const nx = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  const ny = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
  const dists: [DropEdge, number][] = [
    ["left", nx],
    ["right", 1 - nx],
    ["top", ny],
    ["bottom", 1 - ny],
  ];
  dists.sort((a, b) => a[1] - b[1]);
  return dists[0][0];
}

/** Spaces as saved for the next launch. */
export type SavedSpaces = { spaces: Space[]; activeId: string };

/** Panes as they report themselves: the folder their shell is in and their foreground process group. */
export type PaneReports = { cwd: Record<string, string>; group: Record<string, number> };

const SAFE_ID = /^[0-9a-f-]+$/i;
/** A tmux session name: it ends up in tmux args, so keep it to this alphabet. */
export const SESSION_NAME = /^[A-Za-z0-9-]{1,64}$/;
const RESUME = /^(claude --resume|agy --conversation) [0-9a-f-]+$/i;

/** The command that reopens this agent's conversation, or null if its id is not safe to type into a shell. */
export function resumeCommand(s: AgentSession): string | null {
  if (!SAFE_ID.test(s.session_id)) return null;
  return s.harness === "claude" ? `claude --resume ${s.session_id}` : `agy --conversation ${s.session_id}`;
}

/** What to save: each terminal's current folder and agent resume command, plus embedded view leaves as-is. */
export function snapshot(spaces: Space[], activeId: string, panes: PaneReports, sessions: AgentSession[]): SavedSpaces {
  const keep = (node: PaneNode): PaneNode => {
    if (!("pane" in node)) return { ...node, a: keep(node.a), b: keep(node.b) };
    if (isViewLeaf(node)) {
      return { pane: node.pane, kind: "view", section: node.section };
    }
    const sess = node.session ? { session: node.session } : {};
    const group = panes.group[node.pane];
    // Not reported yet (it just opened): keep the resume it was restored with, nothing else it ran.
    if (group === undefined) {
      return { pane: node.pane, cwd: node.cwd, run: node.run && RESUME.test(node.run) ? node.run : undefined, ...sess };
    }
    const agent = sessions.find((s) => s.pgid > 0 && s.pgid === group);
    const run = agent && resumeCommand(agent);
    return agent && run
      ? { pane: node.pane, cwd: agent.cwd, run, ...sess }
      : { pane: node.pane, cwd: panes.cwd[node.pane] ?? node.cwd, ...sess };
  };
  return { spaces: spaces.map((s) => ({ ...s, tabs: s.tabs.map((t) => ({ ...t, root: keep(t.root) })) })), activeId };
}

// Parsed JSON whose shape is being checked.
type Json = any;

const validLeaf = (n: Json): boolean => {
  if (typeof n.pane !== "string") return false;
  if (n.kind === "view") return isSpaceViewSection(n.section);
  // A bad session name is dropped, not fatal: the pane just starts a fresh shell.
  if (n.session !== undefined && !(typeof n.session === "string" && SESSION_NAME.test(n.session))) delete n.session;
  return (n.kind === undefined || n.kind === "terminal") && typeof n.cwd === "string";
};

const validNode = (n: Json): boolean =>
  !!n &&
  (typeof n.pane === "string"
    ? validLeaf(n)
    : (n.dir === "row" || n.dir === "col") && validNode(n.a) && validNode(n.b));

/** Last launch's spaces, or null when there are none or they cannot be read. */
export function parseSaved(raw: string | null): SavedSpaces | null {
  try {
    const saved: Json = JSON.parse(raw ?? "null");
    const ok =
      Array.isArray(saved?.spaces) &&
      saved.spaces.length > 0 &&
      saved.spaces.every(
        (s: Json) =>
          typeof s?.id === "string" &&
          Array.isArray(s.tabs) &&
          s.tabs.length > 0 &&
          s.tabs.every((t: Json) => typeof t?.id === "string" && typeof t.focused === "string" && validNode(t.root)),
      );
    return ok ? { spaces: saved.spaces, activeId: typeof saved.activeId === "string" ? saved.activeId : "" } : null;
  } catch {
    return null;
  }
}

/** The highest `t<n>` id in use, so new ids continue after it. */
export function maxId(saved: SavedSpaces): number {
  const ids = JSON.stringify(saved.spaces).match(/"t\d+"/g) ?? [];
  return Math.max(0, ...ids.map((id) => Number(id.slice(2, -1))));
}

/** Every tmux session name referenced by a terminal leaf in these spaces. */
export function sessionNames(spaces: Space[]): Set<string> {
  const out = new Set<string>();
  const walk = (n: PaneNode) => {
    if (!("pane" in n)) return void (walk(n.a), walk(n.b));
    if (!isViewLeaf(n) && n.session) out.add(n.session);
  };
  spaces.forEach((s) => s.tabs.forEach((t) => walk(t.root)));
  return out;
}

/** Two-letter rail label: first letters of the first two words (split on / - _ space), else the first two letters. */
export function spaceInitials(name: string): string {
  const words = name.split(/[/\-_\s]+/).filter(Boolean);
  const out = words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? name).slice(0, 2);
  return (out || "~").toLowerCase();
}
