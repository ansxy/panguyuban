import React, { useCallback, useEffect, useRef, useState } from "react";
import { type AgentSession, SpaceStatus, spaceStatus, type TermInfo, termKillSession, termSessions } from "./api";
import { HarnessIcon, STATUS } from "./Agents";
import {
  computeDropEdge,
  type DropEdge,
  findLeaf,
  firstPane,
  firstTerminalLeaf,
  isViewLeaf,
  mapPane,
  maxId,
  moveLeafToEdge,
  paneIds,
  type PaneLeaf,
  type PaneNode,
  type PaneSplit,
  parseSaved,
  sessionNames,
  snapshot,
  type Space,
  type SpaceViewSection,
  splitLeafAtEdge,
  type TermTab,
  viewSectionsIn,
} from "./spaces_saved";
import { TerminalView } from "./Terminal";
import { Icon, type IconName } from "./ui";

export type { DropEdge, PaneLeaf, PaneNode, PaneSplit, Space, SpaceViewSection, TermTab };
export { isViewLeaf, viewSectionsIn };

export type DragPayload =
  | { kind: "section"; section: SpaceViewSection; label: string; icon: IconName }
  | { kind: "pane"; sourceSpaceId: string; sourceTabId: string; paneId: string; label: string; icon: IconName };

export type HoverPaneTarget = { spaceId: string; tabId: string; paneId: string; edge: DropEdge };

export type SpaceDragState = {
  payload: DragPayload;
  x: number;
  y: number;
  hoverSpaceId: string | null;
  hoverPane: HoverPaneTarget | null;
};

export type SectionMeta = { label: string; icon: IconName };

const STATUS_POLL_MS = 5_000;
const HOME = "~";
const SAVED_KEY = "panguyuban.spaces";
// After launch, resumed agents take a few seconds to start and be seen; until then the
// saved layout (with their resume commands) is left as it was.
const RESTORE_GRACE_MS = 8_000;
const DRAG_THRESHOLD_PX = 6;
const SPRING_LOAD_MS = 250;

let seq = 0;
const newId = () => `t${++seq}`;

function newTab(cwd: string, run?: string): TermTab {
  const pane = newId();
  return { id: newId(), root: { pane, cwd, run }, focused: pane };
}

function newSpace(): Space {
  const tab = newTab(HOME);
  return { id: newId(), tabs: [tab], activeTab: tab.id };
}

export function spaceName(cwd: string): string {
  return cwd === HOME ? HOME : (cwd.split("/").filter(Boolean).pop() ?? cwd);
}

type Rect = { x: number; y: number; w: number; h: number };

const MIN_RATIO = 0.15;
const clampRatio = (ratio: number) => Math.min(1 - MIN_RATIO, Math.max(MIN_RATIO, ratio));

function halves(node: PaneSplit, r: Rect): [Rect, Rect] {
  const k = node.ratio ?? 0.5;
  return node.dir === "row"
    ? [{ ...r, w: r.w * k }, { ...r, x: r.x + r.w * k, w: r.w * (1 - k) }]
    : [{ ...r, h: r.h * k }, { ...r, y: r.y + r.h * k, h: r.h * (1 - k) }];
}

/** Each pane's box in percent of the tab. */
function layoutPanes(node: PaneNode, r: Rect = { x: 0, y: 0, w: 100, h: 100 }): [PaneLeaf, Rect][] {
  if ("pane" in node) return [[node, r]];
  const [first, second] = halves(node, r);
  return [...layoutPanes(node.a, first), ...layoutPanes(node.b, second)];
}

/** Each split's box, keyed by its path from the root ("", "a", "ab", …), for the drag handles. */
function layoutSplits(node: PaneNode, r: Rect = { x: 0, y: 0, w: 100, h: 100 }, path = ""): [string, PaneSplit, Rect][] {
  if ("pane" in node) return [];
  const [first, second] = halves(node, r);
  return [[path, node, r], ...layoutSplits(node.a, first, path + "a"), ...layoutSplits(node.b, second, path + "b")];
}

/** Replaces the split at `path` with what `f` returns. */
function mapSplit(node: PaneNode, path: string, f: (split: PaneSplit) => PaneSplit): PaneNode {
  if ("pane" in node) return node;
  if (!path) return f(node);
  return path[0] === "a"
    ? { ...node, a: mapSplit(node.a, path.slice(1), f) }
    : { ...node, b: mapSplit(node.b, path.slice(1), f) };
}

function currentTabOf(space: Space | undefined): TermTab | undefined {
  return space?.tabs.find((t) => t.id === space.activeTab) ?? space?.tabs.at(-1);
}

/** Last launch's spaces, with new ids continuing after the saved ones. */
function restoreSpaces() {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(SAVED_KEY);
  } catch {
    // storage unavailable: start with one fresh space
  }
  const saved = parseSaved(raw);
  if (saved) seq = Math.max(seq, maxId(saved));
  return saved;
}

/**
 * Spaces and their tabs (terminals + embedded Panguyuban views). Shells end with the app,
 * but the split layout is saved: the next launch reopens each terminal in its folder,
 * restores embedded views, and resumes any agent that ran in a terminal.
 */
export function useSpaces(sessions: AgentSession[], enabled = true) {
  const [restored] = useState(restoreSpaces);
  const [list, setList] = useState<Space[]>(() => restored?.spaces ?? [newSpace()]);
  const [activeId, setActiveId] = useState(restored?.activeId ?? "");
  // pane id -> the folder its shell is in now (`~`-relative), reported by each pane.
  const [paneCwd, setPaneCwd] = useState<Record<string, string>>({});
  // pane id -> its foreground process group, to find the agent running in it.
  const [paneGroup, setPaneGroup] = useState<Record<string, number>>({});
  const [status, setStatus] = useState<Record<string, SpaceStatus>>({});
  const launchedAt = useRef(Date.now());

  const active = list.find((s) => s.id === activeId) ?? list[0];
  const currentTab = currentTabOf(active);
  const cwdOf = (space: Space | undefined): string => {
    const tab = currentTabOf(space);
    if (!tab) return HOME;
    const focused = findLeaf(tab.root, tab.focused);
    if (focused && !isViewLeaf(focused)) {
      return paneCwd[focused.pane] ?? focused.cwd;
    }
    const tabTerm = firstTerminalLeaf(tab.root);
    if (tabTerm) return paneCwd[tabTerm.pane] ?? tabTerm.cwd;
    for (const other of space?.tabs ?? []) {
      const term = firstTerminalLeaf(other.root);
      if (term) return paneCwd[term.pane] ?? term.cwd;
    }
    return HOME;
  };

  // Saved shortly after each change, so quitting at any moment keeps the last state.
  useEffect(() => {
    if (!enabled) return;
    const wait = Math.max(500, RESTORE_GRACE_MS - (Date.now() - launchedAt.current));
    const timer = setTimeout(() => {
      try {
        const saved = snapshot(list, active?.id ?? "", { cwd: paneCwd, group: paneGroup }, sessions);
        localStorage.setItem(SAVED_KEY, JSON.stringify(saved));
      } catch {
        // storage unavailable: this launch's layout is not kept
      }
    }, wait);
    return () => clearTimeout(timer);
  }, [enabled, list, active?.id, paneCwd, paneGroup, sessions]);

  // Terminals live in tmux sessions that outlive the app, so removing one from the layout
  // (close pane/tab/space) is what ends it. `ready` holds this off until the restore is settled.
  const listRef = useRef(list);
  listRef.current = list;
  const knownSessions = useRef(new Set<string>());
  const ready = useRef(false);
  useEffect(() => {
    const now = sessionNames(list);
    if (ready.current) knownSessions.current.forEach((n) => now.has(n) || void termKillSession(n).catch(() => {}));
    knownSessions.current = now;
  }, [list]);

  // Once after restore: sessions still running in tmux but missing from the layout come back as spaces.
  useEffect(() => {
    if (!enabled) return;
    termSessions()
      .then((all) => {
        const known = sessionNames(listRef.current);
        const orphans = all.filter((o) => !known.has(o.name));
        if (orphans.length === 0) return;
        const spaces = orphans.map((o): Space => {
          const pane = newId();
          const tab: TermTab = { id: newId(), root: { pane, cwd: o.cwd || HOME, session: o.name }, focused: pane };
          return { id: newId(), tabs: [tab], activeTab: tab.id };
        });
        setList((cur) => [...cur, ...spaces]);
      })
      .catch(() => {})
      .finally(() => {
        ready.current = true;
        knownSessions.current = sessionNames(listRef.current);
      });
  }, [enabled]);

  const cwds = [...new Set(list.map(cwdOf))];
  useEffect(() => {
    if (!enabled) return;
    const poll = () =>
      spaceStatus(cwds)
        .then((all) => setStatus(Object.fromEntries(all.map((s) => [s.path, s]))))
        .catch(() => {});
    poll();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") poll();
    }, STATUS_POLL_MS);
    return () => clearInterval(timer);
  }, [enabled, cwds.join("\n")]);

  /** Applies `f` to one space; a space left with no tabs is removed. */
  function updateSpace(id: string, f: (space: Space) => Space): void {
    setList((all) => all.flatMap((s) => (s.id === id ? [f(s)] : [s])).filter((s) => s.tabs.length > 0));
  }

  function updateTab(spaceId: string, tabId: string, f: (tab: TermTab) => TermTab | null): void {
    updateSpace(spaceId, (s) => ({
      ...s,
      tabs: s.tabs.flatMap((t) => (t.id === tabId ? (f(t) ?? []) : [t])),
    }));
  }

  function add(): void {
    const space = newSpace();
    setList((all) => [...all, space]);
    setActiveId(space.id);
  }

  /** New tab in the active space, in the folder its terminal is in. */
  function openTab(): void {
    if (!active) return add();
    const tab = newTab(cwdOf(active));
    updateSpace(active.id, (s) => ({ ...s, tabs: [...s.tabs, tab], activeTab: tab.id }));
  }

  /** Shows the space already in `cwd`, or opens a new one there. */
  function openAt(cwd: string): void {
    const existing = list.find((s) => cwdOf(s) === cwd);
    if (existing) return setActiveId(existing.id);
    const tab = newTab(cwd);
    const space = { id: newId(), tabs: [tab], activeTab: tab.id };
    setList((all) => [...all, space]);
    setActiveId(space.id);
  }

  /** Runs `command` in a new tab of the space already in `cwd`, or of a new space there. */
  function runIn(cwd: string, command: string): void {
    const tab = newTab(cwd, command);
    const existing = list.find((s) => cwdOf(s) === cwd);
    if (existing) {
      updateSpace(existing.id, (s) => ({ ...s, tabs: [...s.tabs, tab], activeTab: tab.id }));
      return setActiveId(existing.id);
    }
    const space = { id: newId(), tabs: [tab], activeTab: tab.id };
    setList((all) => [...all, space]);
    setActiveId(space.id);
  }

  function split(spaceId: string, tabId: string, paneId: string, dir: "row" | "col"): void {
    const pane = newId();
    const targetSpace = list.find((s) => s.id === spaceId);
    const cwd = paneCwd[paneId] ?? cwdOf(targetSpace);
    updateTab(spaceId, tabId, (t) => ({
      ...t,
      root: mapPane(t.root, paneId, (leaf) => ({ dir, a: leaf, b: { pane, cwd } }))!,
      focused: pane,
    }));
  }

  /** Splits `targetPaneId` evenly (50/50) along `edge` with an embedded section view. */
  function splitWithSection(
    spaceId: string,
    tabId: string,
    targetPaneId: string,
    section: SpaceViewSection,
    edge: DropEdge
  ): void {
    const pane = newId();
    updateTab(spaceId, tabId, (t) => ({
      ...t,
      root: splitLeafAtEdge(t.root, targetPaneId, { pane, kind: "view", section }, edge),
      focused: pane,
    }));
  }

  /** Splits a Space's currently active tab's focused pane with `section` on `edge`. */
  function dropSectionOnSpace(spaceId: string, section: SpaceViewSection, edge: DropEdge = "right"): void {
    const pane = newId();
    updateSpace(spaceId, (s) => {
      const tab = currentTabOf(s);
      if (!tab) return s;
      return {
        ...s,
        activeTab: tab.id,
        tabs: s.tabs.map((t) =>
          t.id === tab.id
            ? {
                ...t,
                root: splitLeafAtEdge(t.root, t.focused, { pane, kind: "view", section }, edge),
                focused: pane,
              }
            : t
        ),
      };
    });
  }

  /** Moves an existing pane onto another pane's edge (keeping live shells intact within the same tab). */
  function movePane(
    srcSpaceId: string,
    srcTabId: string,
    srcPaneId: string,
    dstSpaceId: string,
    dstTabId: string,
    dstPaneId: string,
    edge: DropEdge
  ): void {
    if (srcSpaceId === dstSpaceId && srcTabId === dstTabId) {
      if (srcPaneId === dstPaneId) return;
      updateTab(srcSpaceId, srcTabId, (t) => ({
        ...t,
        root: moveLeafToEdge(t.root, srcPaneId, dstPaneId, edge),
        focused: srcPaneId,
      }));
      return;
    }

    setList((all) => {
      const srcSpace = all.find((s) => s.id === srcSpaceId);
      const srcTab = srcSpace?.tabs.find((t) => t.id === srcTabId);
      const sourceLeaf = srcTab ? findLeaf(srcTab.root, srcPaneId) : undefined;
      if (!sourceLeaf) return all;

      const movedLeaf: PaneLeaf = isViewLeaf(sourceLeaf)
        ? sourceLeaf
        : { pane: sourceLeaf.pane, cwd: paneCwd[srcPaneId] ?? sourceLeaf.cwd, session: sourceLeaf.session };

      return all
        .map((s) => {
          let nextTabs = s.tabs;
          if (s.id === dstSpaceId) {
            nextTabs = nextTabs.map((t) =>
              t.id === dstTabId
                ? {
                    ...t,
                    root: splitLeafAtEdge(t.root, dstPaneId, movedLeaf, edge),
                    focused: movedLeaf.pane,
                  }
                : t
            );
          }
          if (s.id === srcSpaceId) {
            nextTabs = nextTabs.flatMap((t) => {
              if (t.id !== srcTabId) return [t];
              const root = mapPane(t.root, srcPaneId, () => null);
              if (!root) return [];
              return [{ ...t, root, focused: t.focused === srcPaneId ? firstPane(root) : t.focused }];
            });
          }
          const nextActive = nextTabs.some((t) => t.id === s.activeTab) ? s.activeTab : (nextTabs.at(-1)?.id ?? "");
          return { ...s, tabs: nextTabs, activeTab: nextActive };
        })
        .filter((s) => s.tabs.length > 0);
    });
  }

  /** Moves an existing pane directly onto another Space row (splits that Space's focused pane right). */
  function movePaneToSpace(srcSpaceId: string, srcTabId: string, srcPaneId: string, dstSpaceId: string): void {
    if (srcSpaceId === dstSpaceId) return;
    const dstSpace = list.find((s) => s.id === dstSpaceId);
    const dstTab = currentTabOf(dstSpace);
    if (!dstTab) return;
    movePane(srcSpaceId, srcTabId, srcPaneId, dstSpaceId, dstTab.id, dstTab.focused, "right");
  }

  /** Moves the divider of the split at `path`; `ratio` is the first side's share. */
  function resizeSplit(spaceId: string, tabId: string, path: string, ratio: number): void {
    updateTab(spaceId, tabId, (t) => ({ ...t, root: mapSplit(t.root, path, (s) => ({ ...s, ratio: clampRatio(ratio) })) }));
  }

  function closePane(spaceId: string, tabId: string, paneId: string): void {
    updateTab(spaceId, tabId, (t) => {
      const root = mapPane(t.root, paneId, () => null);
      if (!root) return null;
      return { ...t, root, focused: t.focused === paneId ? firstPane(root) : t.focused };
    });
  }

  /** Agents running in this space's panes, matched by the pane's foreground process group. */
  function agentsOf(space: Space): { session: AgentSession; tabId: string; pane: string }[] {
    return space.tabs.flatMap((t) =>
      paneIds(t.root).flatMap((pane) => {
        const session = sessions.find((s) => s.pgid > 0 && s.pgid === paneGroup[pane]);
        return session ? [{ session, tabId: t.id, pane }] : [];
      }),
    );
  }

  /** Makes `pane` the focused pane of its tab, that tab current, and its space active. */
  function showPane(spaceId: string, tabId: string, pane: string): void {
    updateSpace(spaceId, (s) => ({
      ...s,
      activeTab: tabId,
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, focused: pane } : t)),
    }));
    setActiveId(spaceId);
  }

  return {
    resizeSplit,
    agentsOf,
    /** The folder a pane's shell is in now, or where it started. */
    paneCwdOf: (pane: string, fallback: string): string => paneCwd[pane] ?? fallback,
    showPane,
    list,
    active,
    currentTab,
    cwdOf,
    status,
    add,
    select: setActiveId,
    remove: (id: string) => setList((all) => all.filter((s) => s.id !== id)),
    openTab,
    openAt,
    runIn,
    selectTab: (tabId: string) => active && updateSpace(active.id, (s) => ({ ...s, activeTab: tabId })),
    closeTab: (tabId: string) => active && updateTab(active.id, tabId, () => null),
    split,
    setSession: (spaceId: string, tabId: string, paneId: string, name: string) =>
      updateTab(spaceId, tabId, (t) => {
        const leaf = findLeaf(t.root, paneId);
        if (!leaf || isViewLeaf(leaf) || leaf.session === name) return t;
        return { ...t, root: mapPane(t.root, paneId, (l) => ({ ...l, session: name })) ?? t.root };
      }),
    splitWithSection,
    dropSectionOnSpace,
    movePane,
    movePaneToSpace,
    splitFocused: (dir: "row" | "col") => active && currentTab && split(active.id, currentTab.id, currentTab.focused, dir),
    closePane,
    /** Closes the focused pane of the current tab; the last one takes its tab with it. */
    closeFocused: () => active && currentTab && closePane(active.id, currentTab.id, currentTab.focused),
    focusPane: (spaceId: string, tabId: string, paneId: string) =>
      updateTab(spaceId, tabId, (t) => (t.focused === paneId ? t : { ...t, focused: paneId })),
    reportInfo: (paneId: string, info: TermInfo) => {
      setPaneCwd((all) => (all[paneId] === info.cwd ? all : { ...all, [paneId]: info.cwd }));
      setPaneGroup((all) => (all[paneId] === info.pgid ? all : { ...all, [paneId]: info.pgid }));
    },
  };
}

export type SpacesState = ReturnType<typeof useSpaces>;

/**
 * Pointer-based drag controller for dropping Panguyuban sections or existing Space panes
 * onto any Space in the sidebar (spring-loaded hover) or onto any pane's 4 split edges.
 * Uses pointer events rather than HTML5 DnD so it works reliably over xterm canvases in WKWebView.
 */
export function useSpaceDrag(
  spaces: SpacesState,
  onSwitchSpace: (spaceId: string) => void
) {
  const [drag, setDrag] = useState<SpaceDragState | null>(null);
  const spacesRef = useRef(spaces);
  spacesRef.current = spaces;
  const switchRef = useRef(onSwitchSpace);
  switchRef.current = onSwitchSpace;

  const beginDrag = useCallback((payload: DragPayload, e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const startX = e.clientX;
    const startY = e.clientY;
    let active = false;
    let latestState: SpaceDragState | null = null;
    let springSpaceId: string | null = null;
    let springTimer: number | null = null;

    const clearSpring = () => {
      if (springTimer !== null) {
        window.clearTimeout(springTimer);
        springTimer = null;
      }
      springSpaceId = null;
    };

    const cleanup = () => {
      clearSpring();
      delete document.documentElement.dataset.spaceDragging;
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onCancel, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };

    const suppressNextClick = () => {
      const stop = (ev: MouseEvent) => {
        ev.preventDefault();
        ev.stopPropagation();
      };
      window.addEventListener("click", stop, true);
      window.setTimeout(() => window.removeEventListener("click", stop, true), 0);
    };

    const hitTest = (x: number, y: number): Pick<SpaceDragState, "hoverSpaceId" | "hoverPane"> => {
      const el = document.elementFromPoint(x, y) as HTMLElement | null;
      const spaceEl = el?.closest<HTMLElement>("[data-space-drop]");
      if (spaceEl?.dataset.spaceDrop) {
        return { hoverSpaceId: spaceEl.dataset.spaceDrop, hoverPane: null };
      }
      const paneEl = el?.closest<HTMLElement>("[data-pane-drop]");
      if (paneEl?.dataset.paneDrop && paneEl.dataset.spaceId && paneEl.dataset.tabId) {
        const paneId = paneEl.dataset.paneDrop;
        if (payload.kind === "pane" && payload.paneId === paneId) {
          return { hoverSpaceId: null, hoverPane: null };
        }
        const edge = computeDropEdge(paneEl.getBoundingClientRect(), x, y);
        return {
          hoverSpaceId: null,
          hoverPane: {
            spaceId: paneEl.dataset.spaceId,
            tabId: paneEl.dataset.tabId,
            paneId,
            edge,
          },
        };
      }
      return { hoverSpaceId: null, hoverPane: null };
    };

    const onMove = (ev: PointerEvent) => {
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD_PX) return;
        active = true;
        document.documentElement.dataset.spaceDragging = "true";
      }
      ev.preventDefault();
      const target = hitTest(ev.clientX, ev.clientY);

      if (target.hoverSpaceId) {
        if (target.hoverSpaceId !== springSpaceId) {
          clearSpring();
          const targetId = target.hoverSpaceId;
          springSpaceId = targetId;
          springTimer = window.setTimeout(() => {
            springTimer = null;
            switchRef.current(targetId);
          }, SPRING_LOAD_MS);
        }
      } else {
        clearSpring();
      }

      latestState = { payload, x: ev.clientX, y: ev.clientY, ...target };
      setDrag(latestState);
    };

    const onUp = (ev: PointerEvent) => {
      cleanup();
      if (!active) return;
      suppressNextClick();
      const finalTarget = hitTest(ev.clientX, ev.clientY);
      const currentSpaces = spacesRef.current;

      if (finalTarget.hoverPane) {
        const hp = finalTarget.hoverPane;
        if (payload.kind === "section") {
          currentSpaces.splitWithSection(hp.spaceId, hp.tabId, hp.paneId, payload.section, hp.edge);
        } else {
          currentSpaces.movePane(
            payload.sourceSpaceId,
            payload.sourceTabId,
            payload.paneId,
            hp.spaceId,
            hp.tabId,
            hp.paneId,
            hp.edge
          );
        }
      } else if (finalTarget.hoverSpaceId) {
        const sid = finalTarget.hoverSpaceId;
        switchRef.current(sid);
        if (payload.kind === "section") {
          currentSpaces.dropSectionOnSpace(sid, payload.section, "right");
        } else {
          currentSpaces.movePaneToSpace(payload.sourceSpaceId, payload.sourceTabId, payload.paneId, sid);
        }
      }

      latestState = null;
      setDrag(null);
    };

    const onCancel = () => {
      cleanup();
      latestState = null;
      setDrag(null);
    };

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        onCancel();
      }
    };

    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onCancel, true);
    window.addEventListener("keydown", onKeyDown, true);
  }, []);

  return { drag, beginDrag };
}

export type SpaceDragController = ReturnType<typeof useSpaceDrag>;

/** Floating pill that follows the pointer while dragging a tab or pane into a Space. */
export function SpaceDragGhost({ drag }: { drag: SpaceDragState | null }) {
  if (!drag) return null;
  return (
    <div
      className="space-drag-ghost"
      style={{ transform: `translate3d(${drag.x + 14}px, ${drag.y + 14}px, 0)` }}
      aria-hidden="true"
    >
      <Icon name={drag.payload.icon} size={13} />
      <span>{drag.payload.label}</span>
    </div>
  );
}

/** Explorer tree: Spaces > tabs > panes, each pane with its agent's live state. */
export function SidebarSpaces(props: {
  spaces: SpacesState;
  inTerminal?: boolean;
  hoverSpaceId?: string | null;
  dragging?: boolean;
  sectionMeta: (section: SpaceViewSection) => SectionMeta;
  onOpen: (id: string) => void;
}) {
  const { spaces } = props;
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [folded, setFolded] = useState<Set<string>>(() => new Set());
  // ponytail: auto-cancel after 4s; WebKit may not focus buttons on click so blur alone is not enough
  useEffect(() => {
    if (!confirmId) return;
    const t = setTimeout(() => setConfirmId(null), 4000);
    return () => clearTimeout(t);
  }, [confirmId]);
  const toggleFold = (id: string) =>
    setFolded((all) => {
      const next = new Set(all);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  return (
    <nav className="sidebar-group sidebar-group--spaces" aria-label="Spaces">
      <div className="nav-group-head">
        <span className="sidebar-title">Spaces</span>
        <button type="button" className="refresh-btn" aria-label="New space" title="New space" onClick={spaces.add}>
          <Icon name="plus" size={13} />
        </button>
      </div>
      <div className="spaces-list" role="tree" aria-label="Spaces, tabs and panes">
        {spaces.list.map((space) => {
          const cwd = spaces.cwdOf(space);
          const name = spaceName(cwd);
          const s = spaces.status[cwd];
          const selected = space.id === spaces.active?.id;
          const current = Boolean(props.inTerminal && selected);
          const dropHover = props.hoverSpaceId === space.id;
          const agents = spaces.agentsOf(space);
          const waiting = agents.some((a) => a.session.status === "waiting");
          const open = !folded.has(space.id);
          return (
            <div key={space.id} className="space-group" role="treeitem" aria-expanded={open} aria-selected={selected}>
              <div
                className="nav-item space-item"
                data-space-drop={space.id}
                data-current={current || undefined}
                data-selected-space={(!current && selected) || undefined}
                data-attention={waiting || undefined}
                data-drop-hover={dropHover || undefined}
                data-drop-ready={props.dragging || undefined}
              >
                <button
                  type="button"
                  className="tree-twisty"
                  aria-label={open ? `Fold ${name}` : `Unfold ${name}`}
                  onClick={() => toggleFold(space.id)}
                >
                  <Icon name={open ? "chevronDown" : "chevronRight"} size={12} />
                </button>
                <button
                  type="button"
                  className="nav-item-main"
                  aria-current={current ? "page" : undefined}
                  title={s?.branch ? `${cwd} (${s.branch})` : cwd}
                  onClick={() => props.onOpen(space.id)}
                >
                  <span className="nav-label">{name}</span>
                  {s?.branch && (
                    <span className="space-branch">
                      {s.ahead > 0 && `↑${s.ahead} `}
                      {s.behind > 0 && `↓${s.behind} `}
                      {s.branch}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className="refresh-btn space-remove"
                  data-confirm={confirmId === space.id || undefined}
                  aria-label={confirmId === space.id ? `End terminals and close space ${name}` : `Close space ${name}`}
                  title={confirmId === space.id ? "Click again to end its terminals" : "Close space (ends its terminals)"}
                  onClick={() => {
                    if (confirmId === space.id) {
                      setConfirmId(null);
                      spaces.remove(space.id);
                    } else setConfirmId(space.id);
                  }}
                  onBlur={() => setConfirmId((c) => (c === space.id ? null : c))}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setConfirmId(null);
                  }}
                >
                  {confirmId === space.id ? "End terminals?" : <Icon name="close" size={12} />}
                </button>
              </div>
              {open && (
                <div className="tree-children" role="group">
                  {space.tabs.map((tab, idx) => {
                    const tabCurrent = selected && tab.id === space.activeTab;
                    const panes = paneIds(tab.root);
                    return (
                      <div key={tab.id} role="treeitem" aria-selected={tabCurrent} aria-expanded>
                        <button
                          type="button"
                          className="tree-row tree-row--tab"
                          data-current={(props.inTerminal && tabCurrent) || undefined}
                          onClick={() => {
                            spaces.showPane(space.id, tab.id, tab.focused);
                            props.onOpen(space.id);
                          }}
                        >
                          <Icon name="terminal" size={12} />
                          <span className="tree-label">Tab {idx + 1}</span>
                          {panes.length > 1 && <span className="tree-meta">{panes.length} panes</span>}
                        </button>
                        <div role="group">
                          {panes.map((pane) => {
                            const leaf = findLeaf(tab.root, pane)!;
                            const agent = agents.find((a) => a.pane === pane)?.session;
                            const folder = isViewLeaf(leaf)
                              ? props.sectionMeta(leaf.section).label
                              : spaceName(spaces.paneCwdOf(pane, leaf.cwd));
                            const label = agent?.name ?? folder;
                            const state = agent ? STATUS[agent.status] : null;
                            return (
                              <button
                                key={pane}
                                type="button"
                                role="treeitem"
                                aria-selected={tabCurrent && tab.focused === pane}
                                className="tree-row tree-row--pane"
                                data-status={agent?.status}
                                data-current={(props.inTerminal && tabCurrent && tab.focused === pane) || undefined}
                                title={agent ? `${agent.name} (${state!.label}, ${agent.cwd})` : folder}
                                onClick={() => {
                                  spaces.showPane(space.id, tab.id, pane);
                                  props.onOpen(space.id);
                                }}
                              >
                                <span className="status-glyph" aria-label={state ? state.label : undefined} aria-hidden={state ? undefined : true}>
                                  {state ? state.glyph : isViewLeaf(leaf) ? "▤" : "›"}
                                </span>
                                {agent && <HarnessIcon harness={agent.harness} size={11} />}
                                <span className="tree-label">{label}</span>
                                {agent && folder !== name && <span className="tree-meta">{folder}</span>}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </nav>
  );
}

const EDGE_LABEL: Record<DropEdge, string> = {
  left: "Split left",
  right: "Split right",
  top: "Split top",
  bottom: "Split bottom",
};

/**
 * Every space's tabs. Terminal leaves stay mounted (hidden when not shown) so shells
 * survive switching tabs, spaces, and views. Embedded view leaves only render while their
 * tab is visible, sharing live app state without duplicate listeners.
 */
export function TerminalStages(props: {
  spaces: SpacesState;
  shown: boolean;
  drag: SpaceDragState | null;
  onStartPaneDrag: (payload: DragPayload, e: React.PointerEvent) => void;
  sectionMeta: (section: SpaceViewSection) => SectionMeta;
  renderView: (section: SpaceViewSection) => React.ReactNode;
  onPopOutSection: (section: SpaceViewSection) => void;
}) {
  const { spaces, drag } = props;
  // In-memory zoom: tab id -> zoomed pane. Others stay mounted (display:none) so shells and xterm survive.
  const [zoomed, setZoomed] = useState<Record<string, string | undefined>>({});
  const toggleZoom = (tabId: string, pane: string) =>
    setZoomed((z) => ({ ...z, [tabId]: z[tabId] === pane ? undefined : pane }));
  const toggleRef = useRef<() => void>(() => {});
  toggleRef.current = () => {
    const tab = spaces.currentTab;
    if (tab && layoutPanes(tab.root).length > 1) toggleZoom(tab.id, tab.focused);
  };
  // Cmd+Shift+Enter (Ctrl+Shift+Enter elsewhere) while focus is inside the visible stage; captured before xterm.
  useEffect(() => {
    const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.repeat || !e.shiftKey || e.altKey || (isMac ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey)) return;
      if (!(e.target as HTMLElement | null)?.closest?.(".term-stage:not([hidden])")) return;
      e.preventDefault();
      e.stopPropagation();
      toggleRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  return (
    <>
      {spaces.list.flatMap((space) => {
        const agents = spaces.agentsOf(space);
        return space.tabs.map((tab) => {
          const visible = props.shown && space.id === spaces.active?.id && tab.id === spaces.currentTab?.id;
          const panes = layoutPanes(tab.root).sort(([a], [b]) => a.pane.localeCompare(b.pane));
          // Zoom holds only while the zoomed pane keeps focus, so a split or focus move never lands on a hidden pane.
          const zoomPane = panes.length > 1 && tab.focused === zoomed[tab.id] && panes.some(([l]) => l.pane === zoomed[tab.id]) ? zoomed[tab.id] : undefined;
          return (
            <main key={tab.id} className="main-stage term-stage" hidden={!visible}>
              {panes.map(([leaf, r]) => {
                const isDropTarget =
                  drag?.hoverPane?.spaceId === space.id &&
                  drag.hoverPane.tabId === tab.id &&
                  drag.hoverPane.paneId === leaf.pane;
                const dropEdge = isDropTarget ? drag!.hoverPane!.edge : null;

                return (
                  <div
                    key={leaf.pane}
                    className="term-slot"
                    hidden={Boolean(zoomPane) && zoomPane !== leaf.pane}
                    style={
                      zoomPane === leaf.pane
                        ? { left: 0, top: 0, width: "100%", height: "100%", zIndex: 3 }
                        : { left: `${r.x}%`, top: `${r.y}%`, width: `${r.w}%`, height: `${r.h}%` }
                    }
                  >
                    {isViewLeaf(leaf) ? (
                      <SpaceViewPane
                        section={leaf.section}
                        meta={props.sectionMeta(leaf.section)}
                        focused={visible && tab.focused === leaf.pane}
                        visible={visible}
                        onFocus={() => spaces.focusPane(space.id, tab.id, leaf.pane)}
                        onPopOut={() => props.onPopOutSection(leaf.section)}
                        onClose={() => spaces.closePane(space.id, tab.id, leaf.pane)}
                        onHeaderPointerDown={(e) => {
                          const meta = props.sectionMeta(leaf.section);
                          props.onStartPaneDrag(
                            {
                              kind: "pane",
                              sourceSpaceId: space.id,
                              sourceTabId: tab.id,
                              paneId: leaf.pane,
                              label: meta.label,
                              icon: meta.icon,
                            },
                            e
                          );
                        }}
                      >
                        {visible ? props.renderView(leaf.section) : null}
                      </SpaceViewPane>
                    ) : (
                      <TerminalView
                        cwd={leaf.cwd}
                        run={leaf.run}
                        session={leaf.session}
                        onSession={(name) => spaces.setSession(space.id, tab.id, leaf.pane, name)}
                        focused={visible && tab.focused === leaf.pane}
                        onFocus={() => spaces.focusPane(space.id, tab.id, leaf.pane)}
                        onInfo={(info) => spaces.reportInfo(leaf.pane, info)}
                        onSplit={(dir) => spaces.split(space.id, tab.id, leaf.pane, dir)}
                        agent={agents.find((a) => a.pane === leaf.pane)?.session}
                        zoomed={zoomPane === leaf.pane}
                        onZoom={panes.length > 1 ? () => { spaces.focusPane(space.id, tab.id, leaf.pane); toggleZoom(tab.id, leaf.pane); } : undefined}
                        onClose={() => spaces.closePane(space.id, tab.id, leaf.pane)}
                        onHeaderPointerDown={(e) =>
                          props.onStartPaneDrag(
                            {
                              kind: "pane",
                              sourceSpaceId: space.id,
                              sourceTabId: tab.id,
                              paneId: leaf.pane,
                              label: spaceName(leaf.cwd),
                              icon: "terminal",
                            },
                            e
                          )
                        }
                      />
                    )}
                    {drag && visible && (
                      <div
                        className="space-drop-layer"
                        data-pane-drop={leaf.pane}
                        data-space-id={space.id}
                        data-tab-id={tab.id}
                      >
                        {dropEdge && (
                          <div className="space-drop-preview" data-edge={dropEdge}>
                            <span>
                              {EDGE_LABEL[dropEdge]} · {drag.payload.label}
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
              {!zoomPane && layoutSplits(tab.root).map(([path, split, r]) => (
                <PaneDivider
                  key={path}
                  split={split}
                  box={r}
                  onResize={(ratio) => spaces.resizeSplit(space.id, tab.id, path, ratio)}
                />
              ))}
            </main>
          );
        });
      })}
    </>
  );
}

function SpaceViewPane(props: {
  section: SpaceViewSection;
  meta: SectionMeta;
  focused: boolean;
  visible: boolean;
  onFocus: () => void;
  onPopOut: () => void;
  onClose: () => void;
  onHeaderPointerDown: (e: React.PointerEvent) => void;
  children: React.ReactNode;
}) {
  return (
    <div className="term-pane space-view-pane" data-focused={props.focused || undefined} onMouseDown={props.onFocus}>
      <div
        className="term-pane-head"
        data-draggable="true"
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          props.onHeaderPointerDown(e);
        }}
      >
        <span className="pane-drag-grip" aria-hidden="true" title="Drag to rearrange pane">
          ⋮⋮
        </span>
        <span className="term-pane-glyph" aria-hidden="true">
          <Icon name={props.meta.icon} size={12} />
        </span>
        <span className="term-pane-cmd">{props.meta.label}</span>
        <span className="term-pane-cwd" />
        <span className="term-pane-tools">
          <button
            type="button"
            className="refresh-btn"
            title={`Open ${props.meta.label} full screen`}
            aria-label={`Open ${props.meta.label} full screen`}
            onClick={props.onPopOut}
          >
            ↗
          </button>
          <button
            type="button"
            className="refresh-btn"
            title={`Close ${props.meta.label} pane`}
            aria-label={`Close ${props.meta.label} pane`}
            onClick={props.onClose}
          >
            ×
          </button>
        </span>
      </div>
      <div className="space-view-body">{props.children}</div>
    </div>
  );
}

/** Drag handle on a split's edge. Arrow keys move it 5%, double-click puts it back to the middle. */
function PaneDivider(props: { split: PaneSplit; box: Rect; onResize: (ratio: number) => void }) {
  const { split, box } = props;
  const row = split.dir === "row";
  const ratio = split.ratio ?? 0.5;
  const at = row
    ? { left: `${box.x + box.w * ratio}%`, top: `${box.y}%`, height: `${box.h}%` }
    : { top: `${box.y + box.h * ratio}%`, left: `${box.x}%`, width: `${box.w}%` };

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    const stage = e.currentTarget.parentElement?.getBoundingClientRect();
    if (!stage) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    document.documentElement.dataset.resizing = row ? "col" : "row";
    const move = (ev: PointerEvent) => {
      const pct = row
        ? ((ev.clientX - stage.left) / stage.width) * 100
        : ((ev.clientY - stage.top) / stage.height) * 100;
      props.onResize(row ? (pct - box.x) / box.w : (pct - box.y) / box.h);
    };
    const target = e.currentTarget;
    const up = () => {
      delete document.documentElement.dataset.resizing;
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      target.removeEventListener("pointercancel", up);
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
    target.addEventListener("pointercancel", up);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const back = row ? "ArrowLeft" : "ArrowUp";
    const forward = row ? "ArrowRight" : "ArrowDown";
    if (e.key !== back && e.key !== forward) return;
    e.preventDefault();
    props.onResize(ratio + (e.key === forward ? 0.05 : -0.05));
  }

  return (
    <div
      className="term-divider"
      data-dir={split.dir}
      style={at}
      role="separator"
      tabIndex={0}
      aria-label="Resize panes"
      aria-orientation={row ? "vertical" : "horizontal"}
      aria-valuemin={Math.round(MIN_RATIO * 100)}
      aria-valuemax={Math.round((1 - MIN_RATIO) * 100)}
      aria-valuenow={Math.round(ratio * 100)}
      onPointerDown={handlePointerDown}
      onKeyDown={handleKeyDown}
      onDoubleClick={() => props.onResize(0.5)}
    />
  );
}
