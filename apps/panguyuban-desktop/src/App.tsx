import React, { Suspense, lazy, useEffect, useRef, useState } from "react";
import {
  approvePr,
  DashboardPayload,
  getDashboardState,
  getPlaneAssetUrl,
  getPrDiff,
  importCalendar,
  listPlaneProjects,
  mergePrAndCloseTicket,
  moveTicket,
  PlaneProject,
  PullRequest,
  saveWorkspaceConfig,
  spaceStatus,
  startTicketBranch,
  syncOne,
  syncProviders,
  Ticket,
  ticketStatuses,
  type TicketStatus,
  WorkspaceConfig,
} from "./api";
import { BackRow, DiffFiles, FilterTabs, Icon, type IconName, Logo, MoreActions } from "./ui";
import { AgentFooter, AgentsView, shortPath, STATUS, useAgents } from "./Agents";
import { BotsView, useBots } from "./Bots";
import { RuntimeView, useRuntime } from "./Runtime";
import { BuilderView, canTeamReview, startTeamReview, useBuilder } from "./Builder";
import { agentById } from "./builder_flow";
import { ProvidersSection } from "./ProvidersSettings";
import { HarnessSection } from "./HarnessSettings";
import { MorningCheckSettings, useMorningCheck } from "./MorningCheck";
import {
  FEATURES,
  type FeatureKey,
  useFeatures,
  useOverviewWidgets,
  useWorkspaceMode,
} from "./features";
import { OnboardingView, type OnboardingResult } from "./Onboarding";
import {
  hubForSection,
  landingSection,
  NAV_HUBS,
  resolveHubTarget,
  visibleHubs,
  type HubKey,
  type SectionKey,
} from "./nav_hubs";
import {
  isFeatureAllowedInMode,
  MODE_STORAGE_KEY,
  ONBOARDED_STORAGE_KEY,
  parseWorkspaceMode,
  presetFeaturesForMode,
  shouldAutoOnboard,
  type WorkspaceMode,
} from "./workspace_mode";
import {
  SidebarSpaces,
  spaceName,
  SpaceDragGhost,
  TerminalStages,
  useSpaceDrag,
  useSpaces,
  viewSectionsIn,
  type SectionMeta,
  type SpaceViewSection,
} from "./Spaces";
import { FolderPanel, PanelMode } from "./FolderPanel";
import { findLeaf, isViewLeaf, paneIds } from "./spaces_saved";
import { RequestsView, useRequests } from "./Requests";
import { type HandoffPrefill, MemoryView } from "./Memory";
import { KnowledgeView } from "./Knowledge";
import { FolderPicker, OverviewView, useCalendar, useProjectFolders, useTicketFolders, withSiblingFolders } from "./Overview";
import { foldersForTicket, formatTicketContext } from "./ticket_folders";
import { THEMES, applyTheme, savedTheme } from "./theme";
// Excalidraw and Mermaid stay out of the main bundle until Design is opened.
const DesignView = lazy(() => import("./Design").then((m) => ({ default: m.DesignView })));
// pdf-lib stays out of the main bundle until Tools is opened.
const ToolsView = lazy(() => import("./Tools").then((m) => ({ default: m.ToolsView })));

// Cytoscape stays out of the main bundle until Service map is opened.
const ServiceMapView = lazy(() => import("./ServiceMap").then((m) => ({ default: m.ServiceMapView })));

type DataState = "full" | "loading" | "empty" | "error";

function formatCiState(pr: PullRequest): string {
  if (pr.ci_state === "Pending") return "Pending";
  if ("Passing" in pr.ci_state) {
    return `${pr.ci_state.Passing.passed} / ${pr.ci_state.Passing.total} pass`;
  }
  return `${pr.ci_state.Failing.failed} / ${pr.ci_state.Failing.total} fail`;
}

/** Ticket list order, and the five steps of the progress track (Cancelled sits outside it). */
const TICKET_GROUPS = [
  { state: "InProgress", label: "In progress" },
  { state: "InReview", label: "In review" },
  { state: "Todo", label: "Todo" },
  { state: "Backlog", label: "Backlog" },
  { state: "Done", label: "Done" },
  { state: "Cancelled", label: "Cancelled" },
];
const TICKET_STEPS = [
  { state: "Backlog", label: "Backlog" },
  { state: "Todo", label: "Todo" },
  { state: "InProgress", label: "In progress" },
  { state: "InReview", label: "In review" },
  { state: "Done", label: "Done" },
];

/** Pull request list order. */
const PR_GROUPS = [
  { state: "ChangesRequested", label: "Changes requested" },
  { state: "ReviewRequired", label: "Review required" },
  { state: "Approved", label: "Approved" },
];

type GateOutcome = "ok" | "bad" | "pending";

/** The review and checks gates of a pull request, as outcome plus the words shown. */
function prGates(pr: PullRequest): {
  review: { outcome: GateOutcome; value: string };
  checks: { outcome: GateOutcome; value: string };
} {
  const review =
    pr.review_state === "Approved"
      ? { outcome: "ok" as const, value: "Approved" }
      : pr.review_state === "ChangesRequested"
        ? { outcome: "bad" as const, value: "Changes requested" }
        : {
            outcome: "pending" as const,
            value: pr.review_requested ? "Waiting for you" : "Waiting for review",
          };
  const outcome: GateOutcome =
    pr.ci_state === "Pending"
      ? "pending"
      : "Failing" in pr.ci_state
        ? "bad"
        : pr.ci_state.Passing.passed === pr.ci_state.Passing.total
          ? "ok"
          : "pending";
  return { review, checks: { outcome, value: formatCiState(pr) } };
}

/** "InProgress" -> "In progress", for states printed as the API stores them. */
function humanize(value: string): string {
  const spaced = value.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Chip colour by what the state means, so the list can be scanned. */
function stateChip(state: string): string {
  if (state === "Approved" || state === "Done") return "chip chip--ok";
  if (state === "ChangesRequested" || state === "Cancelled") return "chip chip--bad";
  if (state === "InProgress" || state === "InReview") return "chip chip--instrument";
  return "chip";
}

const SECTION_META: Record<SpaceViewSection, SectionMeta> = Object.fromEntries(
  NAV_HUBS.flatMap((h) => h.tabs.map((t) => [t.section, { label: t.label, icon: t.icon }]))
) as Record<SpaceViewSection, SectionMeta>;

function prKey(pr: PullRequest): string {
  return `${pr.repo}#${pr.number}`;
}

export function App(): React.JSX.Element {
  // Terminal first: the app opens on the terminals (Today when there is no shell).
  const [section, setSection] = useState<SectionKey>(() => {
    try {
      return landingSection(parseWorkspaceMode(localStorage.getItem(MODE_STORAGE_KEY)));
    } catch {
      return landingSection("developer");
    }
  });
  const [lastTabByHub, setLastTabByHub] = useState<Partial<Record<HubKey, SectionKey>>>({});
  // Last hub shown in the dock, so ⌘J can bring it back.
  const [lastDocked, setLastDocked] = useState<SectionKey>("overview");
  const [ticketView, setTicketView] = useState<TicketView>("assigned");
  const [prView, setPrView] = useState<PrView>("all");
  const [dataState, setDataState] = useState<DataState>("loading");
  const [dashboard, setDashboard] = useState<DashboardPayload | null>(null);
  const [selectedTicketKey, pickTicketKey] = useState<string>("");
  const [selectedPrKey, pickPrKey] = useState<string>("");
  // Narrow panel: list and detail are one column; opening an item drills in, the back row returns to the list.
  const [ticketDrill, setTicketDrill] = useState(false);
  const [prDrill, setPrDrill] = useState(false);
  function setSelectedTicketKey(key: string): void {
    pickTicketKey(key);
    setTicketDrill(true);
  }
  function setSelectedPrKey(key: string): void {
    pickPrKey(key);
    setPrDrill(true);
  }
  const [ticketFilter, setTicketFilter] = useState<string>("");
  const [prFilter, setPrFilter] = useState<string>("");
  const [actionStatus, setActionStatus] = useState<string>("");
  const [settingsStatus, setSettingsStatus] = useState<string>("");
  const [syncError, setSyncError] = useState<string>("");
  // One ticket/PR action at a time; the buttons disable while it runs.
  const [busy, setBusy] = useState(false);
  const [theme, setTheme] = useState(savedTheme());
  // PR key awaiting a second click on merge (it cannot be undone).
  const [confirmMergeKey, setConfirmMergeKey] = useState<string>("");

  const [planeBaseUrl, setPlaneBaseUrl] = useState<string>(
    "https://api.plane.so"
  );
  const [planeWorkspaceSlug, setPlaneWorkspaceSlug] = useState<string>("");
  const [planeProjectId, setPlaneProjectId] = useState<string>("");
  const [planeToken, setPlaneToken] = useState<string>("");
  // PR key -> diff lines (or an error line), fetched when a PR is opened.
  const [diffs, setDiffs] = useState<Record<string, string[]>>({});
  // Failures are kept out of `diffs` so they are never cached; bumping diffTry re-runs the load.
  const [diffErrors, setDiffErrors] = useState<Record<string, string>>({});
  const [diffTry, setDiffTry] = useState(0);
  // Capture pre-mount storage flags synchronously before useLayout's mount effect writes panguyuban.layout.
  const [preMountSignals] = useState(() => {
    try {
      return {
        onboardedRaw: localStorage.getItem(ONBOARDED_STORAGE_KEY),
        hasStoredFeatures: localStorage.getItem("panguyuban.features") !== null,
        hasStoredLayout: localStorage.getItem("panguyuban.layout") !== null,
      };
    } catch {
      return {
        onboardedRaw: null as string | null,
        hasStoredFeatures: false,
        hasStoredLayout: false,
      };
    }
  });
  const [layout, setLayout] = useLayout();
  const [wb, setWb] = useWorkbench();
  const { mode, onboarded, setMode, completeOnboarding, markAutoOnboarded } = useWorkspaceMode();
  const isDev = mode === "developer";
  const bots = useBots(isDev && onboarded);
  const [rerunOnboarding, setRerunOnboarding] = useState(false);
  const [features, setFeature, applyFeatures] = useFeatures();
  const [overviewWidgets, setOverviewWidget, applyOverviewWidgets] = useOverviewWidgets(mode);
  const agents = useAgents(true, isDev && onboarded && features.agents);
  const spaces = useSpaces(agents.sessions, isDev && onboarded);
  // Workbench: hubs dock beside the terminals; only a full-width hub (maximized, Settings, or no shell) hides them.
  const docked = section !== "terminal";
  const dockFull = docked && (!isDev || wb.dockMax || section === "settings");
  const termVisible = isDev && !dockFull;
  const visibleSpaceSections =
    termVisible && spaces.currentTab ? viewSectionsIn(spaces.currentTab.root) : [];
  const runtime = useRuntime(
    section === "runtime" || section === "overview" || visibleSpaceSections.includes("runtime"),
    isDev && onboarded && features.runtime
  );
  const calendar = useCalendar(onboarded && features.meetings);
  const builder = useBuilder(features.prototypes);
  const morningCheck = useMorningCheck();
  const requests = useRequests();
  // Set by an agent's "Hand off": opens the Memory view's composer on that folder.
  const [handoffPrefill, setHandoffPrefill] = useState<HandoffPrefill | null>(null);
  // A view whose feature was just turned off falls back to Overview.
  const sectionFeature: Partial<Record<SectionKey, FeatureKey>> = {
    tickets: "tickets",
    git: "prs",
    knowledge: "knowledge",
    agents: "agents",
    runtime: "runtime",
    builder: "prototypes",
    design: "design",
    requests: "requests",
    servicemap: "servicemap",
    memory: "memory",
    tools: "tools",
  };
  useEffect(() => {
    // Closing the dock also ends its maximized state, so the next hub opens beside the terminals.
    if (section === "terminal" && wb.dockMax) setWb({ dockMax: false });
    const hubKey = hubForSection(section);
    if (hubKey) {
      setLastTabByHub((prev) => (prev[hubKey] === section ? prev : { ...prev, [hubKey]: section }));
      // The explorer follows the hub that just opened in the dock.
      if (wb.activity !== hubKey) setWb({ activity: hubKey });
      setLastDocked(section);
    }
  }, [section]);

  useEffect(() => {
    if (!isDev && (section === "terminal" || section === "bots")) {
      setSection("overview");
      return;
    }
    const needed = sectionFeature[section];
    if (needed && (!features[needed] || !isFeatureAllowedInMode(needed, mode))) {
      const hubKey = hubForSection(section);
      const sibling = hubKey
        ? visibleHubs(mode, features).find((h) => h.key === hubKey)?.tabs[0]?.section
        : undefined;
      setSection(sibling ?? "overview");
    }
  }, [section, features, isDev, mode]);
  // Files or Changes beside the terminals, for the focused terminal's folder.
  const [sidePanel, setSidePanel] = useState<PanelMode | null>(null);
  const space = spaces.status[spaces.cwdOf(spaces.active)];
  const [refreshing, setRefreshing] = useState<"plane" | "git" | null>(null);
  const [planeProjects, setPlaneProjects] = useState<PlaneProject[]>([]);
  const [githubRepo, setGithubRepo] = useState<string>("");
  const [githubToken, setGithubToken] = useState<string>("");
  const [calendarUrl, setCalendarUrl] = useState<string>("");
  const [localRepoPath, setLocalRepoPath] = useState<string>(".");
  const ticketFolders = useTicketFolders();
  const knownFolders = [
    ...spaces.list.map(spaces.cwdOf),
    ...agents.sessions.map((s) => shortPath(s.cwd)),
    shortPath(localRepoPath),
  ];
  const projectFolders = useProjectFolders(knownFolders);

  function applyDashboard(payload: DashboardPayload): void {
    setDashboard(payload);
    setPlaneBaseUrl(payload.config.plane_base_url);
    setPlaneWorkspaceSlug(payload.config.plane_workspace_slug);
    setPlaneProjectId(payload.config.plane_project_id);
    setGithubRepo(payload.config.github_repo);
    setLocalRepoPath(payload.config.local_repo_path);
  }

  useEffect(() => {
    getDashboardState()
      .then((payload) => {
        applyDashboard(payload);
        if (!onboarded) {
          const hasConfiguredWorkspace = Boolean(
            payload.config.plane_workspace_slug ||
              payload.config.github_repo ||
              (payload.config.local_repo_path && payload.config.local_repo_path !== ".") ||
              payload.tickets.length > 0 ||
              payload.pull_requests.length > 0
          );
          if (
            shouldAutoOnboard({
              ...preMountSignals,
              hasConfiguredWorkspace,
            })
          ) {
            markAutoOnboarded();
          }
        }
        setDataState("full");
      })
      .catch((err) => {
        setSyncError(String(err));
        setDataState("error");
      });
  }, []);

  const tickets: Ticket[] = dashboard?.tickets ?? [];
  // Scoped to the active space's GitHub repo; folders without one see every PR.
  const spaceRepo = space?.github_repo?.toLowerCase();
  const prs: PullRequest[] = (dashboard?.pull_requests ?? []).filter(
    (p) => !spaceRepo || p.repo.toLowerCase() === spaceRepo
  );

  const assignedTickets = tickets.filter((t) => t.assigned_to_me);
  const backlogTickets = tickets.filter(
    (t) => t.state === "Todo" || t.state === "Backlog"
  );
  const activeTickets = tickets.filter(
    (t) => t.state === "InProgress" || t.state === "InReview"
  );

  const reviewPrs = prs.filter((p) => p.review_requested);
  const myPrs = prs.filter((p) => !p.review_requested);
  const mergePrs = myPrs.filter(
    (p) => p.review_state === "Approved" && p.mergeable
  );

  const subMenuTickets =
    ticketView === "assigned"
      ? assignedTickets
      : ticketView === "backlog"
        ? backlogTickets
        : ticketView === "active"
          ? activeTickets
          : tickets;

  const filteredTickets = subMenuTickets.filter(
    (t) =>
      t.key.toLowerCase().includes(ticketFilter.toLowerCase()) ||
      t.title.toLowerCase().includes(ticketFilter.toLowerCase())
  );

  const subMenuPrs =
    prView === "review"
      ? reviewPrs
      : prView === "merge"
        ? mergePrs
        : prView === "mine"
          ? myPrs
          : prs;

  const filteredPrs = subMenuPrs.filter(
    (p) =>
      String(p.number).includes(prFilter) ||
      p.repo.toLowerCase().includes(prFilter.toLowerCase()) ||
      p.title.toLowerCase().includes(prFilter.toLowerCase()) ||
      p.source_branch.toLowerCase().includes(prFilter.toLowerCase())
  );

  const activeTicket =
    filteredTickets.find((t) => t.key === selectedTicketKey) ??
    filteredTickets[0];
  const activeTicketFolders = activeTicket ? foldersForTicket(ticketFolders.map, activeTicket.key) : [];
  const activeTicketBaseFolder = activeTicketFolders[0] ?? "";

  const activePr =
    filteredPrs.find((p) => prKey(p) === selectedPrKey) ??
    filteredPrs[0];

  const activePrKey = activePr ? prKey(activePr) : "";
  const activeDiff = activePr?.diff_preview.length
    ? activePr.diff_preview
    : diffs[activePrKey];

  const prVisible = section === "git" || visibleSpaceSections.includes("git");
  useEffect(() => {
    if (!prVisible || !activePr || activeDiff) return;
    setDiffErrors((e) => (activePrKey in e ? { ...e, [activePrKey]: "" } : e));
    getPrDiff(activePr.repo, activePr.number)
      .then((lines) => setDiffs((d) => ({ ...d, [activePrKey]: lines })))
      .catch((err) => setDiffErrors((e) => ({ ...e, [activePrKey]: String(err) })));
  }, [prVisible, activePrKey, diffTry]);

  const linkedPrForTicket = activeTicket
    ? prs.find((p) => p.linked_ticket_key === activeTicket.key)
    : undefined;
  const ticketGroups = TICKET_GROUPS.map((g) => ({
    ...g,
    items: filteredTickets.filter((t) => t.state === g.state),
  })).filter((g) => g.items.length > 0);
  const prGroups = PR_GROUPS.map((g) => ({
    ...g,
    items: filteredPrs.filter((p) => p.review_state === g.state),
  })).filter((g) => g.items.length > 0);
  const gates = activePr ? prGates(activePr) : undefined;
  const mergeBlock = !activePr
    ? undefined
    : !activePr.mergeable
      ? "GitHub reports this PR can't be merged yet"
      : activePr.ci_state !== "Pending" && "Failing" in activePr.ci_state
        ? "Checks are failing"
        : activePr.review_state === "ChangesRequested"
          ? "Changes were requested"
          : undefined;
  const linkedKey = activePr?.linked_ticket_key ?? undefined;
  const stepIndex = TICKET_STEPS.findIndex((s) => s.state === activeTicket?.state);
  const ciFailing =
    !!linkedPrForTicket &&
    linkedPrForTicket.ci_state !== "Pending" &&
    "Failing" in linkedPrForTicket.ci_state;
  const updatedDate = activeTicket?.updated_at ? new Date(activeTicket.updated_at) : null;
  const updatedAt =
    updatedDate && !Number.isNaN(updatedDate.getTime())
      ? updatedDate.toLocaleString(undefined, {
          day: "numeric",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
        })
      : "";

  // Which side Cmd+W / Cmd+D mean while a hub is docked beside the terminals (see the key handler).
  const activeSide = useRef<"dock" | "term">("term");

  function handleMenuSelect(nextSection: SectionKey, view?: PrView): void {
    activeSide.current = nextSection === "terminal" ? "term" : "dock";
    setSection(nextSection);
    if (view) setPrView(view);
    if (dashboard) setDataState("full");
    setActionStatus("");
    setConfirmMergeKey("");
  }

  /** Brings the terminals back on screen without closing the docked hub (unless it covers them). */
  function showTerminals(): void {
    if (!isDev) return;
    activeSide.current = "term";
    if (wb.dockMax) setWb({ dockMax: false });
    if (section === "settings") setSection("terminal");
  }

  /** Shows the pane of a waiting agent (`id`, or the first one); the status bar and ⇧⌘U use it. */
  function jumpToWaiting(id?: string): void {
    for (const space of spaces.list) {
      const hit = spaces.agentsOf(space).find(
        (a) => a.session.status === "waiting" && (!id || a.session.session_id === id)
      );
      if (hit) {
        spaces.showPane(space.id, hit.tabId, hit.pane);
        showTerminals();
        return;
      }
    }
    // Not running in one of our panes: open it in Agents instead.
    const target = id ?? agents.sessions.find((s) => s.status === "waiting")?.session_id;
    if (target) {
      agents.setSelectedId(target);
      handleMenuSelect("agents");
    }
  }

  function openSpace(id: string): void {
    spaces.select(id);
    showTerminals();
  }

  const spaceDrag = useSpaceDrag(spaces, openSpace);

  function openTerminalTab(): void {
    spaces.openTab();
    showTerminals();
  }

  // Mac: ⌘T new tab, ⌘D split right, ⇧⌘D split down, ⌘W close the focused terminal or active request tab.
  // Workbench: ⌘J hide/show the docked hub, ⌘B hide/show the explorer, ⌘\ maximize/restore the hub,
  // ⇧⌘U jump to the agent waiting on you.
  // Other OS: Ctrl+Shift+ the same keys (E splits down), since plain Ctrl+D/W/B belong to the shell.
  // Captured before xterm sees them. Close Window is ⇧⌘W in the app menu, so ⌘W never closes the app.
  useEffect(() => {
    const mark = (e: Event) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest?.(".dock")) activeSide.current = "dock";
      else if (el?.closest?.(".center")) activeSide.current = "term";
    };
    window.addEventListener("pointerdown", mark, true);
    window.addEventListener("focusin", mark, true);
    return () => {
      window.removeEventListener("pointerdown", mark, true);
      window.removeEventListener("focusin", mark, true);
    };
  }, []);
  useEffect(() => {
    const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
    function onKey(e: KeyboardEvent): void {
      if (e.altKey || (isMac ? !e.metaKey || e.ctrlKey : !e.ctrlKey || !e.shiftKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      // Holding a shortcut must not open/close terminals or flicker panels over and over.
      if (e.repeat) {
        if ("tdewjbu".includes(key) || e.code === "Backslash") e.preventDefault();
        return;
      }
      // With a hub docked, close/split mean the side last clicked or focused; a keydown's target is often <body>.
      const inDock = docked && activeSide.current === "dock";
      if (key === "t" && isDev) {
        e.preventDefault();
        openTerminalTab();
      } else if ((key === "d" || (key === "e" && !isMac)) && termVisible && !inDock) {
        e.preventDefault();
        spaces.splitFocused(key === "e" || (isMac && e.shiftKey) ? "col" : "row");
      } else if (key === "w" && (!isMac || !e.shiftKey)) {
        // ponytail: swallowed on purpose even when nothing closes, so ⌘W never takes the window down.
        e.preventDefault();
        if (section === "requests" && requests.currentTab && (inDock || !termVisible)) requests.closeTab(requests.currentTab.id);
        else if (termVisible && !inDock) spaces.closeFocused();
      } else if (key === "j" && isDev) {
        e.preventDefault();
        setSection(docked ? "terminal" : lastDocked);
      } else if (key === "b") {
        e.preventDefault();
        setLayout({ sidebarCollapsed: !layout.sidebarCollapsed });
      } else if (e.code === "Backslash" && isDev && docked && section !== "settings") {
        e.preventDefault();
        setWb({ dockMax: !wb.dockMax });
      } else if (key === "u" && e.shiftKey && isDev) {
        e.preventDefault();
        jumpToWaiting();
      }
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  async function handleSyncProviders(): Promise<void> {
    setDataState("loading");
    calendar.refresh();
    try {
      const next = await syncProviders();
      applyDashboard(next);
      setDataState("full");
    } catch (err) {
      setSyncError(String(err));
      setDataState("error");
    }
  }

  async function handleRefresh(kind: "plane" | "git"): Promise<void> {
    setRefreshing(kind);
    try {
      const next = await syncOne(kind === "plane" ? "sync_plane" : "sync_github");
      applyDashboard(next);
      setActionStatus(
        kind === "plane"
          ? `Tickets refreshed: ${next.tickets.length}`
          : `GitHub refreshed: ${next.pull_requests.length} PRs`
      );
    } catch (err) {
      setActionStatus(`${kind === "plane" ? "Tickets" : "GitHub"}: ${String(err)}`);
    } finally {
      setRefreshing(null);
    }
  }

  async function runAction(action: () => Promise<string>): Promise<void> {
    setBusy(true);
    try {
      setActionStatus(await action());
    } catch (err) {
      setActionStatus(String(err));
    } finally {
      setBusy(false);
    }
  }

  /** The local clone of `repo` (`owner/name`): a folder in or beside the ones already known. */
  async function findRepoFolder(repo: string): Promise<string | null> {
    const known = [
      ...spaces.list.map(spaces.cwdOf),
      shortPath(localRepoPath),
      ...agents.sessions.map((s) => shortPath(s.cwd)),
    ];
    const candidates = await withSiblingFolders(known);
    const found = (await spaceStatus(candidates)).find((s) => s.github_repo?.toLowerCase() === repo.toLowerCase());
    return found?.path ?? null;
  }

  /** Starts `claude` in a terminal at the PR's repo, to review it or resolve its merge conflicts. */
  async function runAgentOnPr(pr: PullRequest, kind: "review" | "conflicts"): Promise<void> {
    try {
      const folder = await findRepoFolder(pr.repo);
      if (!folder) {
        setActionStatus(`No local clone of ${pr.repo} found. Open it in a terminal once, then try again.`);
        return;
      }
      const n = pr.number;
      const where = `#${n} in ${pr.repo} (${pr.source_branch} into ${pr.target_branch})`;
      const prompt =
        kind === "review"
          ? `Review pull request ${where}. Read it with \`gh pr view ${n} --repo ${pr.repo}\` and \`gh pr diff ${n} --repo ${pr.repo}\`. List bugs, risky changes and missing tests, most severe first, each with file and line. Do not change any files and do not post anything to GitHub unless I ask.`
          : `Pull request ${where} cannot be merged because of conflicts. If this working tree has uncommitted changes, stop and tell me first. Otherwise fetch origin, check out ${pr.source_branch}, merge origin/${pr.target_branch} into it and resolve the conflicts, keeping the intent of both sides. Run the project's checks, then show me the resolution and wait for my go-ahead before committing or pushing.`;
      spaces.runIn(folder, `claude '${prompt.replace(/'/g, "'\\''")}'`);
      showTerminals();
    } catch (err) {
      setActionStatus(String(err));
    }
  }

  function handleCheckoutTicketBranch(ticketKey: string, repoPath?: string): Promise<void> {
    return runAction(async () => {
      const folder = repoPath ?? foldersForTicket(ticketFolders.map, ticketKey)[0];
      const branch = await startTicketBranch(ticketKey, folder);
      applyDashboard(await getDashboardState());
      return folder ? `Checked out ${branch} in ${folder}` : `Checked out ${branch}`;
    });
  }

  async function handleCopyTicketContext(ticket: Ticket, folders: string[]): Promise<void> {
    const text = formatTicketContext(ticket, folders);
    try {
      await navigator.clipboard.writeText(text);
      setActionStatus(
        folders.length > 1
          ? `Copied ${ticket.key} + ${folders.length} folders`
          : `Copied ${ticket.key} link`
      );
    } catch (err) {
      setActionStatus(`Could not copy context: ${String(err)}`);
    }
  }

  function handleOpenTicketInTerminal(ticket: Ticket, folders: string[]): void {
    const base = folders[0];
    if (!base) return;
    void navigator.clipboard?.writeText(formatTicketContext(ticket, folders)).catch(() => {});
    spaces.openAt(base);
    showTerminals();
  }

  function handleMoveTicket(ticketKey: string, status: TicketStatus): Promise<void> {
    return runAction(async () => {
      await moveTicket(ticketKey, status.id);
      applyDashboard(await getDashboardState());
      return `Moved ${ticketKey} to ${status.name}`;
    });
  }

  function handleApproveActivePr(): Promise<void> {
    return runAction(async () => {
      await approvePr(activePr.repo, activePr.number);
      applyDashboard(await getDashboardState());
      return `Approved ${prKey(activePr)}`;
    });
  }

  function handleMergeActivePr(): Promise<void> {
    setConfirmMergeKey("");
    return runAction(async () => {
      applyDashboard(
        await mergePrAndCloseTicket(activePr.repo, activePr.number, activePr.linked_ticket_key)
      );
      return activePr.linked_ticket_key
        ? `Merged ${prKey(activePr)} and closed ${activePr.linked_ticket_key}`
        : `Merged ${prKey(activePr)}`;
    });
  }

  async function handleLoadPlaneProjects(): Promise<void> {
    setSettingsStatus("Loading Plane projects…");
    try {
      const projects = await listPlaneProjects(
        planeBaseUrl.trim(),
        planeWorkspaceSlug.trim(),
        planeToken || undefined
      );
      setPlaneProjects(projects);
      setSettingsStatus(`Plane connected: ${projects.length} projects`);
    } catch (err) {
      setSettingsStatus(`Plane: ${String(err)}`);
    }
  }

  // Like top-bar, list the workspace's projects once settings or knowledge base open.
  useEffect(() => {
    if (
      (section === "settings" || (section === "knowledge" && planeWorkspaceSlug.trim())) &&
      planeProjects.length === 0
    ) {
      void handleLoadPlaneProjects();
    }
  }, [section, planeWorkspaceSlug]);

  async function handleImportCalendar(file: File | undefined): Promise<void> {
    if (!file) return;
    try {
      const count = await importCalendar(await file.text());
      calendar.refresh();
      setSettingsStatus(`Imported ${count} events from ${file.name}`);
    } catch (err) {
      setSettingsStatus(`Calendar: ${String(err)}`);
    }
  }

  async function handleSaveSettings(): Promise<void> {
    const baseConfig: WorkspaceConfig = dashboard?.config ?? {
      issue_provider: "plane.so",
      plane_base_url: "https://api.plane.so",
      plane_workspace_slug: "",
      plane_project_id: "",
      git_provider: "github",
      github_api_url: "https://api.github.com",
      github_repo: "",
      local_repo_path: ".",
    };
    const updatedConfig = await saveWorkspaceConfig(
      {
        ...baseConfig,
        plane_base_url: planeBaseUrl.trim(),
        plane_workspace_slug: planeWorkspaceSlug.trim(),
        plane_project_id: planeProjectId.trim(),
        github_repo: githubRepo.trim(),
        local_repo_path: localRepoPath,
      },
      planeToken || undefined,
      githubToken || undefined,
      calendarUrl || undefined
    );
    if (dashboard) {
      setDashboard({ ...dashboard, config: updatedConfig });
    }
    setPlaneToken("");
    setGithubToken("");
    if (calendarUrl.trim()) calendar.refresh();
    setCalendarUrl("");
    setSettingsStatus("Settings saved");
  }

  function switchMode(next: WorkspaceMode): void {
    setMode(next);
    applyFeatures(presetFeaturesForMode(next));
    if (
      next === "non-developer" &&
      (section === "terminal" ||
        section === "git" ||
        section === "agents" ||
        section === "bots" ||
        section === "runtime" ||
        section === "requests" ||
        section === "servicemap" ||
        section === "memory")
    ) {
      setSection("overview");
    }
  }

  async function handleOnboardingComplete(result: OnboardingResult): Promise<void> {
    if (result.calendarUrl) {
      const baseConfig: WorkspaceConfig = dashboard?.config ?? {
        issue_provider: "plane.so",
        plane_base_url: planeBaseUrl,
        plane_workspace_slug: planeWorkspaceSlug,
        plane_project_id: planeProjectId,
        git_provider: "github",
        github_api_url: "https://api.github.com",
        github_repo: githubRepo,
        local_repo_path: localRepoPath,
      };
      try {
        const updatedConfig = await saveWorkspaceConfig(
          baseConfig,
          undefined,
          undefined,
          result.calendarUrl
        );
        if (dashboard) {
          setDashboard({ ...dashboard, config: updatedConfig });
        }
        calendar.refresh();
        setCalendarUrl("");
      } catch {
        // Calendar URL can be retried in Settings; don't block entering the app.
      }
    }
    completeOnboarding(result.mode);
    applyFeatures(presetFeaturesForMode(result.mode));
    applyOverviewWidgets(result.widgets);
    setRerunOnboarding(false);
    setSection(landingSection(result.mode));
  }

  const hubs = visibleHubs(mode, features);
  const activeHubKey = hubForSection(section);
  const activeHub = hubs.find((h) => h.key === activeHubKey) ?? null;
  // The explorer's activity falls back when its hub is hidden (mode or feature toggles).
  const activity: Activity =
    wb.activity === "terminal"
      ? isDev
        ? "terminal"
        : (hubs[0]?.key ?? "overview")
      : hubs.some((h) => h.key === wb.activity)
        ? wb.activity
        : isDev
          ? "terminal"
          : (hubs[0]?.key ?? "overview");
  const activityHub = hubs.find((h) => h.key === activity) ?? null;
  const activityLabel = activity === "terminal" ? "Terminals" : (activityHub?.label ?? "");
  const dockLabel = section === "settings" ? "Settings" : (activeHub?.label ?? "");

  /** Activity bar click: show that explorer and open its hub in the dock; clicking the open one again hides the explorer. */
  function pickActivity(key: Activity): void {
    const alreadyShown = key === activity && !layout.sidebarCollapsed && (key === "terminal" || activeHubKey === key);
    if (alreadyShown) {
      setLayout({ sidebarCollapsed: true });
      return;
    }
    setWb({ activity: key });
    if (layout.sidebarCollapsed) setLayout({ sidebarCollapsed: false });
    if (key === "terminal") {
      showTerminals();
      return;
    }
    const hub = hubs.find((h) => h.key === key);
    if (hub) handleMenuSelect(resolveHubTarget(hub, lastTabByHub));
  }

  function tabCount(key: SectionKey): number | undefined {
    switch (key) {
      case "tickets":
        return tickets.length;
      case "git":
        return prs.length;
      case "agents":
        return agents.sessions.length;
      case "bots":
        return bots.runningCount > 0 ? bots.runningCount : undefined;
      case "builder":
        return builder.projects.length;
      case "runtime":
        return runtime.activeCount;
      case "requests":
        return requests.drafts.length;
      default:
        return undefined;
    }
  }

  function hubMeta(hub: (typeof hubs)[number]): {
    count?: number;
    attention?: boolean;
    waitingCount?: number;
  } {
    if (hub.key === "overview") return {};
    if (hub.key === "agents") {
      return {
        attention: agents.waiting > 0,
        waitingCount: agents.waiting,
        count:
          (features.agents ? agents.sessions.length : 0) + bots.runningCount,
      };
    }
    const total = hub.tabs.reduce((sum, tab) => sum + (tabCount(tab.section) ?? 0), 0);
    return { count: total > 0 ? total : undefined };
  }

  if (!onboarded && dataState === "loading") {
    return (
      <div className="onboarding-shell">
        <div className="onboarding-card" role="status" aria-live="polite">
          <div className="onboarding-brand">
            <Logo />
            <span className="measured">Loading…</span>
          </div>
          <div className="skeleton-line"></div>
          <div className="skeleton-line"></div>
        </div>
      </div>
    );
  }

  if (!onboarded) {
    return (
      <OnboardingView
        availableAgentsCount={builder.liveAgents.length}
        onImportCalendar={handleImportCalendar}
        onComplete={handleOnboardingComplete}
      />
    );
  }

  function renderSection(viewSection: SpaceViewSection): React.ReactNode {
    const needed = sectionFeature[viewSection];
    if (needed && (!features[needed] || !isFeatureAllowedInMode(needed, mode))) {
      return (
        <main className="main-stage main-stage--single">
          <section className="pane">
            <div className="state-box" aria-live="polite">
              <h2>{SECTION_META[viewSection].label} is turned off</h2>
              <p className="lead">Enable it in Settings to use it here.</p>
              <button type="button" className="btn btn--primary" onClick={() => handleMenuSelect("settings")}>
                Open settings
              </button>
            </div>
          </section>
        </main>
      );
    }
    return (
      <>
          {dataState === "loading" && (
            <main className="main-stage main-stage--single">
              <section className="pane">
                <div className="state-box" aria-live="polite">
                  <h1>{isDev ? "Syncing tickets and pull requests…" : "Loading your workspace…"}</h1>
                  <div className="skeleton-line"></div>
                  <div className="skeleton-line"></div>
                  <div className="skeleton-line"></div>
                </div>
              </section>
            </main>
          )}

          {(dataState === "empty" ||
              (dataState === "full" &&
                ((viewSection === "tickets" && tickets.length === 0) || (viewSection === "git" && prs.length === 0)))) && (
            <main className="main-stage main-stage--single work-stage">
              <section className="pane">
                {(viewSection === "tickets" || viewSection === "git") && (
                  <div className="pane-header">
                    <h1>{viewSection === "git" ? "Pull requests" : "Tickets"}</h1>
                    <div className="pane-tools">
                      {viewSection === "git" && (
                        <span className="chip chip--instrument">
                          {space?.github_repo || dashboard?.config.github_repo || "All repos"}
                        </span>
                      )}
                      <PaneRefresh
                        label={viewSection === "git" ? "Pull requests" : "Tickets"}
                        refreshing={refreshing === (viewSection === "git" ? "git" : "plane")}
                        disabled={refreshing !== null}
                        onRefresh={() => handleRefresh(viewSection === "git" ? "git" : "plane")}
                      />
                    </div>
                  </div>
                )}
                <div className="state-box" aria-live="polite">
                  <h2>{viewSection === "git" ? "No pull requests here" : "No tickets here"}</h2>
                  <p className="lead">
                    Nothing is waiting on you, or it has not synced yet.
                  </p>
                  <button
                    type="button"
                    className="btn btn--primary"
                    onClick={isDev ? handleSyncProviders : () => void handleRefresh("plane")}
                  >
                    Sync now
                  </button>
                </div>
              </section>
            </main>
          )}

          {dataState === "error" &&
            (viewSection === "tickets" || viewSection === "git" || (isDev && viewSection === "overview")) && (
            <main className="main-stage main-stage--single">
              <section className="pane">
                <div className="state-box" aria-live="polite">
                  <h1>{isDev ? "Could not sync tickets and pull requests" : "Could not load workspace data"}</h1>
                  <p className="lead">
                    {syncError || "The sync failed."}{" "}
                    {isDev
                      ? "Check your ticket tracker and GitHub tokens in Settings, or retry."
                      : "Check your ticket tracker settings, or retry."}
                  </p>
                  <div className="action-group">
                    <button
                      type="button"
                      className="btn btn--primary"
                      onClick={() => handleMenuSelect("settings")}
                    >
                      Open settings
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={isDev ? handleSyncProviders : () => void handleRefresh("plane")}
                    >
                      Retry sync
                    </button>
                  </div>
                </div>
              </section>
            </main>
          )}

          {dataState === "full" && viewSection === "tickets" && tickets.length > 0 && (
            <main className="main-stage work-stage" data-focus={layout.detailFocused || undefined} data-drill={ticketDrill || undefined}>
              <section id="ticket-list" className="pane pane--list" aria-label="Ticket queue">
                <Splitter
                  label="Resize list"
                  controls="ticket-list"
                  value={layout.listWidth}
                  min={260}
                  max={720}
                  defaultValue={DEFAULT_LAYOUT.listWidth}
                  onChange={(listWidth) => setLayout({ listWidth })}
                />
                <div className="pane-header">
                  <h1>Tickets</h1>
                  <div className="pane-tools">
                    {dashboard?.config.plane_project_id && (
                      <span className="chip chip--instrument">
                        {planeProjects.find((p) => p.id === dashboard.config.plane_project_id)?.identifier ??
                          dashboard.config.plane_project_id}
                      </span>
                    )}
                    <PaneRefresh
                      label="Tickets"
                      refreshing={refreshing === "plane"}
                      disabled={refreshing !== null}
                      onRefresh={() => handleRefresh("plane")}
                    />
                  </div>
                </div>

                <FilterTabs
                  label="Ticket filter"
                  value={ticketView}
                  onChange={setTicketView}
                  options={[
                    { value: "assigned", label: "Mine", count: assignedTickets.length },
                    { value: "backlog", label: "Todo", count: backlogTickets.length },
                    { value: "active", label: "In progress", count: activeTickets.length },
                    { value: "all", label: "All", count: tickets.length },
                  ]}
                />

                <div className="filter-bar">
                  <label htmlFor="ticket-search" className="visually-hidden">
                    Filter tickets
                  </label>
                  <input
                    id="ticket-search"
                    name="ticket-search"
                    type="search"
                    autoComplete="off"
                    inputMode="search"
                    className="input-field"
                    placeholder="Filter by key or title"
                    value={ticketFilter}
                    onChange={(e) => setTicketFilter(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape" && ticketFilter) {
                        e.preventDefault();
                        e.stopPropagation();
                        setTicketFilter("");
                      }
                    }}
                  />
                </div>

                {ticketGroups.map((group) => (
                  <section key={group.state} className="ticket-group" aria-label={`${group.label} tickets`}>
                    <div className="ticket-group-head">
                      <h2>{group.label}</h2>
                      <span className="measured">{group.items.length}</span>
                    </div>
                    <ul className="ticket-rows">
                      {group.items.map((ticket) => {
                        const selected = ticket.key === activeTicket?.key;
                        const priority = ticket.priority?.toLowerCase();
                        return (
                          <li key={ticket.key}>
                            <button
                              type="button"
                              className="ticket-row"
                              data-selected={selected ? "true" : "false"}
                              aria-current={selected ? "true" : undefined}
                              onClick={() => setSelectedTicketKey(ticket.key)}
                            >
                              <span className="ticket-row-top">
                                <span className="ticket-row-key">{ticket.key}</span>
                                {(priority === "urgent" || priority === "high") && (
                                  <span className="ticket-row-priority" data-priority={priority}>
                                    {humanize(priority)}
                                  </span>
                                )}
                              </span>
                              <span className="ticket-row-title">{ticket.title}</span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ))}
                {filteredTickets.length === 0 && (
                  <p className="ticket-empty">
                    No tickets match this filter{" "}
                    <button type="button" className="btn" onClick={() => setTicketFilter("")}>
                      Clear filter
                    </button>
                  </p>
                )}
              </section>

              {!activeTicket ? (
                <section className="pane pane--detail ticket-detail" aria-label="Selected ticket">
                  <BackRow label="Tickets" onBack={() => setTicketDrill(false)} />
                  <div className="state-box">
                    <h2>No ticket selected</h2>
                    <p className="lead">Nothing matches the current filter.</p>
                  </div>
                </section>
              ) : (
              <section
                className="pane pane--detail ticket-detail"
                aria-label="Selected ticket"
              >
                <BackRow label="Tickets" onBack={() => setTicketDrill(false)} />
                <div className="ticket-head">
                  <span className="measured-ink">{activeTicket.key}</span>
                  <div className="pane-tools">
                    <TicketStatusPicker
                      ticket={activeTicket}
                      disabled={busy}
                      onMove={(status) => handleMoveTicket(activeTicket.key, status)}
                    />
                    {activeTicket.url && (
                      <a href={activeTicket.url} target="_blank" rel="noreferrer" className="btn btn--sm">
                        Open in browser
                      </a>
                    )}
                    <FocusButton layout={layout} setLayout={setLayout} />
                  </div>
                </div>
                <h2 className="ticket-title">{activeTicket.title}</h2>

                {stepIndex >= 0 && (
                  <p className="ticket-track-label" aria-hidden="true">
                    Step {stepIndex + 1} of {TICKET_STEPS.length} · <strong>{TICKET_STEPS[stepIndex].label}</strong>
                    {isDev && linkedPrForTicket && (
                      <span className="ticket-track-pr" data-failing={ciFailing || undefined}>
                        #{linkedPrForTicket.number} {formatCiState(linkedPrForTicket)}
                      </span>
                    )}
                  </p>
                )}
                <ol className="ticket-track" aria-label="Ticket progress">
                  {TICKET_STEPS.map((step, idx) => (
                    <li
                      key={step.state}
                      title={step.label}
                      data-step={idx < stepIndex ? "past" : idx === stepIndex ? "current" : "later"}
                      aria-current={idx === stepIndex ? "step" : undefined}
                    >
                      <span>{step.label}</span>
                      {isDev && step.state === "InReview" && linkedPrForTicket && (
                        <span
                          className="ticket-track-pr"
                          data-failing={ciFailing || undefined}
                        >
                          #{linkedPrForTicket.number} {formatCiState(linkedPrForTicket)}
                        </span>
                      )}
                    </li>
                  ))}
                </ol>
                {activeTicket.state === "Cancelled" && (
                  <p className="ticket-cancelled">Cancelled</p>
                )}

                {isDev && (
                <div className="ticket-folders" aria-label="Project folders">
                  <span className="field-label">
                    Project folders{activeTicketFolders.length > 1 ? " (first opens Space)" : ""}
                  </span>
                  <div className="ticket-folders-row">
                    {activeTicketFolders.map((folder, idx) => {
                      const label = folder.replace(/^~\//, "");
                      return (
                        <span
                          key={folder}
                          className={idx === 0 ? "chip chip--person ticket-folder-chip" : "chip chip--instrument ticket-folder-chip"}
                          title={idx === 0 ? `Base folder: ${folder}` : `Related folder: ${folder} (click to make Base)`}
                        >
                          {idx === 0 ? (
                            <>
                              <strong>Base</strong>
                              <span className="ticket-folder-path">{label}</span>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="ticket-folder-promote"
                              title={`Make ${label} the base folder`}
                              onClick={() => ticketFolders.promote(activeTicket.key, folder)}
                            >
                              {label}
                            </button>
                          )}
                          <button
                            type="button"
                            className="ticket-folder-remove"
                            aria-label={`Remove folder ${label}`}
                            title={`Remove ${label}`}
                            onClick={() => ticketFolders.remove(activeTicket.key, folder)}
                          >
                            <Icon name="close" size={11} />
                          </button>
                        </span>
                      );
                    })}
                    <FolderPicker
                      id={`ticket-folder-${activeTicket.key}`}
                      label={`Add folder for ${activeTicket.key}`}
                      value=""
                      placeholder={activeTicketFolders.length ? "Add folder…" : "Pick base folder…"}
                      options={projectFolders.filter((f) => !activeTicketFolders.includes(f))}
                      onChange={(f) => ticketFolders.add(activeTicket.key, f)}
                    />
                  </div>
                </div>
                )}

                {isDev ? (
                <div className="action-bar">
                  <div className="action-group">
                    <button
                      type="button"
                      className="btn btn--primary"
                      disabled={!activeTicketBaseFolder}
                      title={
                        activeTicketBaseFolder
                          ? `Open ${activeTicketBaseFolder} in terminal and copy ticket context`
                          : "Pick a project folder above first"
                      }
                      onClick={() => handleOpenTicketInTerminal(activeTicket, activeTicketFolders)}
                    >
                      Open in terminal
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void handleCopyTicketContext(activeTicket, activeTicketFolders)}
                    >
                      Copy context
                    </button>
                    <MoreActions>
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() => handleCheckoutTicketBranch(activeTicket.key)}
                    >
                      Checkout branch
                    </button>
                    {linkedPrForTicket ? (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => {
                          setSelectedPrKey(prKey(linkedPrForTicket));
                          handleMenuSelect("git", "all");
                        }}
                      >
                        Open pull request #{linkedPrForTicket.number}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => handleMenuSelect("git", "merge")}
                      >
                        Open pull requests
                      </button>
                    )}
                    </MoreActions>
                  </div>
                  <span className="measured" role="status">{actionStatus}</span>
                </div>
                ) : actionStatus ? (
                <div className="action-bar">
                  <span className="measured" role="status">{actionStatus}</span>
                </div>
                ) : null}
                <div className="ticket-body">
                  <TicketDescription
                    text={activeTicket.description}
                    ticketUrl={activeTicket.url}
                  />
                  <dl className="ticket-facts">
                    <div>
                      <dt>Assignee</dt>
                      <dd>{activeTicket.assignee ?? "Unassigned"}</dd>
                    </div>
                    <div>
                      <dt>Priority</dt>
                      <dd>{activeTicket.priority ? humanize(activeTicket.priority) : "None"}</dd>
                    </div>
                    {updatedAt && (
                      <div>
                        <dt>Updated</dt>
                        <dd>{updatedAt}</dd>
                      </div>
                    )}
                    {isDev && (
                    <div>
                      <dt>Pull request</dt>
                      <dd>
                        {linkedPrForTicket
                          ? `#${linkedPrForTicket.number} ${formatCiState(linkedPrForTicket)}`
                          : "None yet"}
                      </dd>
                    </div>
                    )}
                  </dl>
                </div>

              </section>
              )}
            </main>
          )}

          {dataState === "full" && viewSection === "git" && prs.length > 0 && (
            <main className="main-stage work-stage" data-focus={layout.detailFocused || undefined} data-drill={prDrill || undefined}>
              <section id="pr-list" className="pane pane--list" aria-label="GitHub pull request queue">
                <Splitter
                  label="Resize list"
                  controls="pr-list"
                  value={layout.listWidth}
                  min={260}
                  max={720}
                  defaultValue={DEFAULT_LAYOUT.listWidth}
                  onChange={(listWidth) => setLayout({ listWidth })}
                />
                <div className="pane-header">
                  <h1>Pull requests</h1>
                  <div className="pane-tools">
                    <span className="chip chip--instrument">
                      {space?.github_repo || dashboard?.config.github_repo || "All repos"}
                    </span>
                    <PaneRefresh
                      label="Pull requests"
                      refreshing={refreshing === "git"}
                      disabled={refreshing !== null}
                      onRefresh={() => handleRefresh("git")}
                    />
                  </div>
                </div>

                <FilterTabs
                  label="Pull request filter"
                  value={prView}
                  onChange={setPrView}
                  options={[
                    { value: "review", label: "To review", count: reviewPrs.length },
                    { value: "mine", label: "Mine", count: myPrs.length },
                    { value: "merge", label: "Ready", count: mergePrs.length },
                    { value: "all", label: "All", count: prs.length },
                  ]}
                />

                <div className="filter-bar">
                  <label htmlFor="pr-search" className="visually-hidden">
                    Filter pull requests
                  </label>
                  <input
                    id="pr-search"
                    name="pr-search"
                    type="search"
                    autoComplete="off"
                    inputMode="search"
                    className="input-field"
                    placeholder="Filter by PR number or branch"
                    value={prFilter}
                    onChange={(e) => setPrFilter(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape" && prFilter) {
                        e.preventDefault();
                        e.stopPropagation();
                        setPrFilter("");
                      }
                    }}
                  />
                </div>

                {prGroups.map((group) => (
                  <section key={group.state} className="ticket-group" aria-label={`${group.label} pull requests`}>
                    <div className="ticket-group-head">
                      <h2>{group.label}</h2>
                      <span className="measured">{group.items.length}</span>
                    </div>
                    <ul className="ticket-rows">
                      {group.items.map((pr) => {
                        const selected = prKey(pr) === activePrKey;
                        const checksFailing = pr.ci_state !== "Pending" && "Failing" in pr.ci_state;
                        return (
                          <li key={prKey(pr)}>
                            <button
                              type="button"
                              className="ticket-row"
                              data-selected={selected ? "true" : "false"}
                              aria-current={selected ? "true" : undefined}
                              onClick={() => setSelectedPrKey(prKey(pr))}
                            >
                              <span className="ticket-row-top">
                                <span className="ticket-row-key">{`${pr.repo.split("/").pop()}#${pr.number}`}</span>
                                {checksFailing ? (
                                  <span className="ticket-row-priority" data-priority="urgent">
                                    Checks failing
                                  </span>
                                ) : (
                                  <span className="pr-row-size">
                                    +{pr.additions} −{pr.deletions}
                                  </span>
                                )}
                              </span>
                              <span className="ticket-row-title">{pr.title}</span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ))}
                {filteredPrs.length === 0 && (
                  <p className="ticket-empty">
                    No pull requests match this filter{" "}
                    <button type="button" className="btn" onClick={() => setPrFilter("")}>
                      Clear filter
                    </button>
                  </p>
                )}
              </section>

              {!activePr ? (
                <section className="pane pane--detail ticket-detail" aria-label="Selected pull request inspector">
                  <BackRow label="Pull requests" onBack={() => setPrDrill(false)} />
                  <div className="state-box">
                    <h2>No pull request selected</h2>
                    <p className="lead">Nothing matches the current filter.</p>
                  </div>
                </section>
              ) : (
              <section
                className="pane pane--detail ticket-detail"
                aria-label="Selected pull request inspector"
              >
                <BackRow label="Pull requests" onBack={() => setPrDrill(false)} />
                <div className="ticket-head">
                  <span className="measured-ink">{prKey(activePr)}</span>
                  <div className="pane-tools">
                    {activePr.url && (
                      <a href={activePr.url} target="_blank" rel="noreferrer" className="btn btn--sm">
                        Open on GitHub
                      </a>
                    )}
                    <FocusButton layout={layout} setLayout={setLayout} />
                  </div>
                </div>
                <h2 className="ticket-title">{activePr.title}</h2>
                <p className="pr-byline">
                  {activePr.source_branch} into {activePr.target_branch}, by {activePr.author}
                </p>

                <div className="pr-gates">
                  <dl aria-label="Merge readiness">
                    <div data-outcome={gates!.review.outcome}>
                      <dt>Review</dt>
                      <dd>{gates!.review.value}</dd>
                    </div>
                    <div data-outcome={gates!.checks.outcome}>
                      <dt>Checks</dt>
                      <dd>{gates!.checks.value}</dd>
                    </div>
                    <div data-outcome={activePr.mergeable ? "ok" : "bad"}>
                      <dt>Conflicts</dt>
                      <dd>{activePr.mergeable ? "None" : "Can't merge yet"}</dd>
                    </div>
                  </dl>
                  <div className="action-group">
                    {activePr.review_requested ? (
                      <button
                        type="button"
                        className="btn btn--primary"
                        disabled={busy}
                        onClick={handleApproveActivePr}
                      >
                        Approve
                      </button>
                    ) : confirmMergeKey === prKey(activePr) ? (
                      <>
                        <button
                          type="button"
                          className="btn btn--primary"
                          disabled={busy}
                          onClick={handleMergeActivePr}
                        >
                          {activePr.linked_ticket_key
                            ? `Confirm: merge and close ${activePr.linked_ticket_key}`
                            : "Confirm merge"}
                        </button>
                        <button type="button" className="btn" onClick={() => setConfirmMergeKey("")}>
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn--primary"
                        disabled={busy || !!mergeBlock}
                        title={mergeBlock}
                        onClick={() => setConfirmMergeKey(prKey(activePr))}
                      >
                        Merge
                      </button>
                    )}
                    <button type="button" className="btn" disabled={busy} onClick={() => runAgentOnPr(activePr, "review")}>
                      Review with agent
                    </button>
                    <MoreActions>
                    {!activePr.mergeable && (
                      <button
                        type="button"
                        className="btn"
                        disabled={busy}
                        onClick={() => runAgentOnPr(activePr, "conflicts")}
                      >
                        Resolve conflicts with agent
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn"
                      disabled={busy}
                      onClick={() =>
                        handleCheckoutTicketBranch(
                          activePr.linked_ticket_key ?? activePr.source_branch
                        )
                      }
                    >
                      Checkout branch
                    </button>
                    </MoreActions>
                  </div>
                </div>
                <span className="measured" role="status">
                  {actionStatus}
                </span>

                <dl className="pr-facts">
                  <div>
                    <dt>Changes</dt>
                    <dd className="pr-facts-num">
                      +{activePr.additions} −{activePr.deletions}
                    </dd>
                  </div>
                  <div>
                    <dt>Linked ticket</dt>
                    <dd>
                      {linkedKey && features.tickets && tickets.some((t) => t.key === linkedKey) ? (
                        <button
                          type="button"
                          className="pr-facts-link"
                          onClick={() => {
                            setSelectedTicketKey(linkedKey);
                            handleMenuSelect("tickets");
                          }}
                        >
                          {linkedKey}
                        </button>
                      ) : (
                        linkedKey ?? "None"
                      )}
                    </dd>
                  </div>
                </dl>

                <section className="pr-files" aria-label="Files changed">
                  <h3>
                    Files changed
                    {activeDiff && activeDiff.length > 0 && (
                      <span className="measured">
                        {Math.max(1, activeDiff.filter((l) => l.startsWith("diff --git ")).length)}
                      </span>
                    )}
                  </h3>
                  {!activeDiff && diffErrors[activePrKey] ? (
                    <div className="diff-panel" role="alert">
                      <div className="diff-line">Could not load diff: {diffErrors[activePrKey]}</div>
                      <button type="button" className="btn" onClick={() => setDiffTry((n) => n + 1)}>
                        Retry
                      </button>
                    </div>
                  ) : !activeDiff ? (
                    <div className="diff-panel">
                      <div className="diff-line">Loading diff…</div>
                    </div>
                  ) : activeDiff.length === 0 ? (
                    <div className="diff-panel">
                      <div className="diff-line">No changes</div>
                    </div>
                  ) : (
                    <DiffFiles lines={activeDiff} />
                  )}
                </section>
              </section>
              )}
            </main>
          )}

          {dataState === "full" && viewSection === "agents" && (
            <main className="main-stage" data-focus={layout.detailFocused || undefined}>
              <AgentsView
                agents={agents}
                teams={features.prototypes ? builder.projects.flatMap((p) =>
                  p.teamReview
                    ? [{ projectId: p.id, name: p.name, agentLabel: agentById(p.interviewAgent)?.label ?? "Agent", review: p.teamReview }]
                    : []
                ) : []}
                reviewable={
                  features.prototypes
                    ? builder.projects.filter(canTeamReview).map((p) => ({ id: p.id, name: p.name }))
                    : []
                }
                onStartTeam={(id) => startTeamReview(builder, id)}
                onOpenTeam={(id) => {
                  builder.select(id);
                  setSection("builder");
                }}
                splitter={
                  <Splitter
                    label="Resize list"
                    controls="agent-list"
                    value={layout.listWidth}
                    min={260}
                    max={720}
                    defaultValue={DEFAULT_LAYOUT.listWidth}
                    onChange={(listWidth) => setLayout({ listWidth })}
                  />
                }
                focusButton={<FocusButton layout={layout} setLayout={setLayout} />}
                refreshButton={
                  <PaneRefresh
                    label="Agents"
                    refreshing={agents.refreshing}
                    disabled={agents.refreshing}
                    onRefresh={agents.refresh}
                  />
                }
                onHandOff={
                  features.memory
                    ? (cwd, name) => {
                        setHandoffPrefill({ folder: shortPath(cwd), task: name });
                        handleMenuSelect("memory");
                      }
                    : undefined
                }
              />
            </main>
          )}

          {dataState !== "loading" && viewSection === "bots" && (
            <main className="main-stage" data-focus={layout.detailFocused || undefined}>
              <BotsView
                state={bots}
                splitter={
                  <Splitter
                    label="Resize list"
                    controls="bots-list"
                    value={layout.listWidth}
                    min={260}
                    max={720}
                    defaultValue={DEFAULT_LAYOUT.listWidth}
                    onChange={(listWidth) => setLayout({ listWidth })}
                  />
                }
                focusButton={<FocusButton layout={layout} setLayout={setLayout} />}
                onOpenInTerminal={(cwd, cmd) => {
                  spaces.runIn(cwd, cmd);
                  handleMenuSelect("terminal");
                }}
              />
            </main>
          )}

          {dataState !== "loading" && viewSection === "runtime" && (
            <main className="main-stage" data-focus={layout.detailFocused || undefined}>
              <RuntimeView
                runtime={runtime}
                splitter={
                  <Splitter
                    label="Resize list"
                    controls="runtime-list"
                    value={layout.listWidth}
                    min={260}
                    max={720}
                    defaultValue={DEFAULT_LAYOUT.listWidth}
                    onChange={(listWidth) => setLayout({ listWidth })}
                  />
                }
                focusButton={<FocusButton layout={layout} setLayout={setLayout} />}
                refreshButton={
                  <PaneRefresh
                    label="Runtime"
                    refreshing={runtime.refreshing}
                    disabled={runtime.refreshing}
                    onRefresh={runtime.refresh}
                  />
                }
              />
            </main>
          )}

          {dataState !== "loading" && viewSection === "builder" && (
            <main
              className={builder.project ? "main-stage main-stage--builder" : "main-stage main-stage--single"}
            >
              <BuilderView builder={builder} />
            </main>
          )}

          {dataState !== "loading" && viewSection === "design" && (
            <main className="main-stage main-stage--single">
              <Suspense fallback={null}>
                <DesignView builder={builder} onOpenPrototypes={() => handleMenuSelect("builder")} />
              </Suspense>
            </main>
          )}

          {(dataState === "full" || (!isDev && dataState === "error")) && viewSection === "overview" && (
            <main className="main-stage main-stage--single">
              <OverviewView
                mode={mode}
                features={features}
                widgets={overviewWidgets}
                onToggleWidget={setOverviewWidget}
                calendar={calendar}
                myActiveTickets={assignedTickets.filter((t) => t.state === "InProgress" || t.state === "InReview")}
                reviewPrs={reviewPrs}
                mergePrs={mergePrs}
                agents={agents.sessions}
                runtime={isDev && features.runtime ? runtime : undefined}
                bots={isDev ? bots : undefined}
                prototypes={builder.projects}
                knownFolders={knownFolders}
                ticketFolders={ticketFolders.map}
                onSetBaseFolder={ticketFolders.promote}
                onOpenInTerminal={(folder) => {
                  spaces.openAt(folder);
                  showTerminals();
                }}
                onOpenTicket={(key) => {
                  setTicketView("assigned");
                  setSelectedTicketKey(key);
                  handleMenuSelect("tickets");
                }}
                onOpenPr={(pr, view) => {
                  setSelectedPrKey(prKey(pr));
                  handleMenuSelect("git", view);
                }}
                onOpenAgent={(id) => {
                  agents.setSelectedId(id);
                  handleMenuSelect("agents");
                }}
                onOpenBot={(botId) => {
                  if (botId) {
                    const found = bots.bots.find((b) => b.id === botId);
                    if (found) bots.selectBot(found);
                  }
                  handleMenuSelect("bots");
                }}
                onOpenRuntime={() => handleMenuSelect("runtime")}
                onOpenRuntimeContainer={(id) => {
                  runtime.selectContainer(id);
                  handleMenuSelect("runtime");
                }}
                onOpenRuntimePort={(pid) => {
                  runtime.selectPort(pid);
                  handleMenuSelect("runtime");
                }}
                onOpenPrototype={(id) => {
                  builder.select(id);
                  handleMenuSelect("builder");
                }}
                onNewPrototype={() => {
                  builder.select(null);
                  handleMenuSelect("builder");
                }}
                onOpenSettings={() => handleMenuSelect("settings")}
                refreshButton={
                  isDev ? (
                    <PaneRefresh
                      label="Overview"
                      refreshing={refreshing !== null}
                      disabled={refreshing !== null}
                      onRefresh={handleSyncProviders}
                    />
                  ) : features.tickets ? (
                    <PaneRefresh
                      label="Tickets"
                      refreshing={refreshing === "plane"}
                      disabled={refreshing !== null}
                      onRefresh={() => void handleRefresh("plane")}
                    />
                  ) : undefined
                }
              />
            </main>
          )}

          {dataState === "full" && viewSection === "requests" && <RequestsView requests={requests} />}

          {dataState !== "loading" && viewSection === "servicemap" && (
            <Suspense fallback={null}>
              <ServiceMapView />
            </Suspense>
          )}

          {dataState === "full" && viewSection === "memory" && (
            <MemoryView prefill={handoffPrefill} runIn={spaces.runIn} showTerminal={() => showTerminals()} />
          )}

          {dataState !== "loading" && viewSection === "knowledge" && (
            <KnowledgeView
              discoveredFolders={[
                ...projectFolders,
                ...Object.values(ticketFolders.map).flat(),
                ...spaces.list.map(spaces.cwdOf),
              ]}
              planeProjects={planeProjects}
              onOpenInSpaces={
                isDev
                  ? (folder) => {
                      const existing = spaces.list.find((s) => spaces.cwdOf(s) === folder);
                      if (existing) {
                        openSpace(existing.id);
                      } else {
                        spaces.openAt(folder);
                        showTerminals();
                      }
                    }
                  : undefined
              }
            />
          )}

          {dataState !== "loading" && viewSection === "tools" && (
            <main className="main-stage main-stage--single">
              <Suspense fallback={null}>
                <ToolsView />
              </Suspense>
            </main>
          )}

      </>
    );
  }

  /** The explorer column for a hub: its views, then the items worth jumping to. */
  function renderExplorer(): React.ReactNode {
    if (!activityHub) return null;
    const views = (
      <nav className="sidebar-group" aria-label={`${activityHub.label} views`}>
        {activityHub.tabs.map((tab) => {
          const dragSection = isDev ? tab.section : null;
          return (
            <NavItem
              key={tab.section}
              icon={tab.icon}
              label={tab.label}
              count={tabCount(tab.section)}
              waitingCount={tab.section === "agents" ? agents.waiting : undefined}
              attention={tab.section === "agents" && agents.waiting > 0}
              current={section === tab.section}
              collapsed={false}
              onSelect={() => handleMenuSelect(tab.section)}
              onDragPointerDown={
                dragSection && dragSection !== "terminal" && dragSection !== "settings"
                  ? (e) => spaceDrag.beginDrag({ kind: "section", section: dragSection, ...SECTION_META[dragSection] }, e)
                  : undefined
              }
            />
          );
        })}
      </nav>
    );
    type Item = { key: string; glyph?: string; state?: string; label: string; meta?: string; current: boolean; open: () => void };
    const lists: { title: string; empty: string; items: Item[] }[] = [];
    if (activity === "agents" && features.agents) {
      lists.push({
        title: "Sessions",
        empty: "No agent sessions running",
        items: [...agents.sessions]
          .sort((a, b) => STATUS[a.status].rank - STATUS[b.status].rank)
          .map((a) => ({
            key: a.session_id,
            glyph: STATUS[a.status].glyph,
            state: a.status,
            label: a.name,
            meta: spaceName(shortPath(a.cwd)),
            current: section === "agents" && agents.selectedId === a.session_id,
            open: () => {
              agents.setSelectedId(a.session_id);
              handleMenuSelect("agents");
            },
          })),
      });
    }
    if (activity === "work") {
      if (features.tickets) {
        lists.push({
          title: "Assigned to you",
          empty: "No tickets assigned to you",
          items: assignedTickets.slice(0, 40).map((t) => ({
            key: t.key,
            label: t.title,
            meta: t.key,
            current: section === "tickets" && selectedTicketKey === t.key,
            open: () => {
              setTicketView("assigned");
              setSelectedTicketKey(t.key);
              handleMenuSelect("tickets");
            },
          })),
        });
      }
      if (isDev && features.prs) {
        lists.push({
          title: "Pull requests",
          empty: "No open pull requests",
          items: prs.slice(0, 40).map((pr) => ({
            key: prKey(pr),
            label: pr.title,
            meta: `#${pr.number}`,
            current: section === "git" && selectedPrKey === prKey(pr),
            open: () => {
              setSelectedPrKey(prKey(pr));
              handleMenuSelect("git");
            },
          })),
        });
      }
    }
    if (activity === "overview") {
      const waitingAgents = isDev ? agents.sessions.filter((a) => a.status === "waiting") : [];
      lists.push({
        title: "Needs you",
        empty: "Nothing is waiting on you",
        items: [
          ...waitingAgents.map((a) => ({
            key: a.session_id,
            glyph: STATUS.waiting.glyph,
            state: "waiting",
            label: a.name,
            meta: spaceName(shortPath(a.cwd)),
            current: false,
            open: () => jumpToWaiting(a.session_id),
          })),
          ...(isDev && features.prs ? reviewPrs : []).map((pr) => ({
            key: prKey(pr),
            label: pr.title,
            meta: `review #${pr.number}`,
            current: false,
            open: () => {
              setSelectedPrKey(prKey(pr));
              handleMenuSelect("git", "review");
            },
          })),
          ...(features.tickets ? assignedTickets.filter((t) => t.state === "InProgress" || t.state === "InReview") : []).map((t) => ({
            key: t.key,
            label: t.title,
            meta: t.key,
            current: false,
            open: () => {
              setTicketView("assigned");
              setSelectedTicketKey(t.key);
              handleMenuSelect("tickets");
            },
          })),
        ],
      });
    }
    if (activity === "studio" && features.prototypes) {
      lists.push({
        title: "Prototypes",
        empty: "No prototypes yet",
        items: builder.projects.map((p) => ({
          key: p.id,
          label: p.name,
          meta: p.stage,
          current: section === "builder" && builder.project?.id === p.id,
          open: () => {
            builder.select(p.id);
            handleMenuSelect("builder");
          },
        })),
      });
    }
    return (
      <div className="explorer-body">
        {views}
        {lists.map((list) => (
          <section key={list.title} className="explorer-list" aria-label={list.title}>
            <h3 className="sidebar-title explorer-list-title">
              {list.title}
              {list.items.length > 0 && <span className="measured">{list.items.length}</span>}
            </h3>
            {list.items.length === 0 ? (
              <p className="explorer-empty">{list.empty}</p>
            ) : (
              list.items.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className="tree-row explorer-item"
                  data-status={item.state}
                  data-current={item.current || undefined}
                  title={item.meta ? `${item.label} (${item.meta})` : item.label}
                  onClick={item.open}
                >
                  {item.glyph && <span className="status-glyph">{item.glyph}</span>}
                  <span className="tree-label">{item.label}</span>
                  {item.meta && <span className="tree-meta">{item.meta}</span>}
                </button>
              ))
            )}
          </section>
        ))}
      </div>
    );
  }

  const statusLead = (
    <>
      {isDev && spaces.active && (
        <button
          type="button"
          className="status-item"
          title="Show Spaces"
          onClick={() => {
            setWb({ activity: "terminal" });
            setLayout({ sidebarCollapsed: false });
            showTerminals();
          }}
        >
          <Icon name="terminal" size={12} />
          {spaceName(spaces.cwdOf(spaces.active))}
        </button>
      )}
      {isDev && space?.branch && (
        <span className="status-item" title={space.github_repo ? `${space.github_repo} (${space.branch})` : space.branch}>
          <Icon name="pr" size={12} />
          {space.branch}
          {space.ahead > 0 && <span> ↑{space.ahead}</span>}
          {space.behind > 0 && <span> ↓{space.behind}</span>}
        </span>
      )}
      {agents.waiting > 0 && (
        <button
          type="button"
          className="status-item status-item--waiting"
          title="Jump to the agent waiting on you (⇧⌘U)"
          onClick={() => jumpToWaiting()}
        >
          {STATUS.waiting.glyph} {agents.waiting} waiting
        </button>
      )}
      {agents.busy > 0 && (
        <span className="status-item status-item--busy">
          {STATUS.busy.glyph} {agents.busy} working
        </span>
      )}
    </>
  );

  // What the window can give the docked hub: activity bar 48, explorer, terminals' 240 minimum.
  // ponytail: read at render, no resize listener; the CSS flex-shrink covers a window shrinking in between.
  const dockMaxW = Math.max(280, Math.min(1200, window.innerWidth - 48 - (layout.sidebarCollapsed ? 0 : layout.sidebarWidth) - 240));
  const dockW = Math.min(wb.dockWidth, dockMaxW);

  return (
    <>
    {rerunOnboarding && (
      <OnboardingView
        initialMode={mode}
        initialWidgets={overviewWidgets}
        canCancel
        availableAgentsCount={builder.liveAgents.length}
        onImportCalendar={handleImportCalendar}
        onComplete={handleOnboardingComplete}
        onCancel={() => setRerunOnboarding(false)}
      />
    )}
    <div
      className="app-shell"
      hidden={rerunOnboarding}
      data-dock-full={dockFull || undefined}
      style={
        {
          "--sidebar-w": `${layout.sidebarWidth}px`,
          "--list-w": `${layout.listWidth}px`,
          "--dock-w": `${dockW}px`,
        } as React.CSSProperties
      }
    >
      <div className="workbench">
        <nav className="activity-bar" aria-label="Activities">
          <span className="activity-logo" title="Panguyuban">
            <Logo size={18} />
          </span>
          {isDev && (
            <ActivityButton
              icon="terminal"
              label="Terminals"
              current={activity === "terminal"}
              badge={agents.waiting}
              onSelect={() => pickActivity("terminal")}
            />
          )}
          {hubs.map((hub) => (
            <ActivityButton
              key={hub.key}
              icon={hub.icon}
              label={hub.label}
              current={activity === hub.key}
              open={activeHubKey === hub.key}
              onSelect={() => pickActivity(hub.key)}
            />
          ))}
          <span className="activity-spacer" />
          <ActivityButton
            icon="settings"
            label="Settings"
            current={false}
            open={section === "settings"}
            onSelect={() => handleMenuSelect("settings")}
          />
          <button
            type="button"
            className="activity-mode"
            aria-label={`${isDev ? "Developer" : "Non-developer"} mode, change it in Settings`}
            title={`${isDev ? "Developer" : "Non-developer"} mode`}
            onClick={() => handleMenuSelect("settings")}
          >
            {isDev ? "D" : "N"}
          </button>
        </nav>

        {!layout.sidebarCollapsed && (
          <aside id="sidebar" className="sidebar explorer" aria-label={`${activityLabel} explorer`}>
            <Splitter
              label="Resize explorer"
              controls="sidebar"
              value={layout.sidebarWidth}
              min={180}
              max={420}
              defaultValue={DEFAULT_LAYOUT.sidebarWidth}
              onChange={(sidebarWidth) => setLayout({ sidebarWidth })}
            />
            <div className="explorer-head">
              <h2 className="explorer-title">{activityLabel}</h2>
              <button
                type="button"
                className="collapse-btn"
                aria-controls="sidebar"
                aria-expanded
                aria-label="Hide explorer (⌘B)"
                title="Hide explorer (⌘B)"
                onClick={() => setLayout({ sidebarCollapsed: true })}
              >
                <Icon name="collapse" size={14} />
              </button>
            </div>
            {activity === "terminal" ? (
              <SidebarSpaces
                spaces={spaces}
                inTerminal={termVisible}
                hoverSpaceId={spaceDrag.drag?.hoverSpaceId}
                dragging={Boolean(spaceDrag.drag)}
                sectionMeta={(s) => SECTION_META[s]}
                onOpen={openSpace}
              />
            ) : (
              renderExplorer()
            )}
          </aside>
        )}

        {/* Always mounted in Developer mode (hidden only under a maximized hub) so shells keep running. */}
        {isDev && (
          <div className="stage center" hidden={dockFull}>
            <div className="tabbar term-tabbar" role="toolbar" aria-label="Terminal tabs">
              {(spaces.active?.tabs ?? []).map((tab, idx) => {
                const current = tab.id === spaces.currentTab?.id;
                const focused = findLeaf(tab.root, tab.focused);
                const label = !focused
                  ? `Tab ${idx + 1}`
                  : isViewLeaf(focused)
                    ? SECTION_META[focused.section].label
                    : spaceName(spaces.paneCwdOf(focused.pane, focused.cwd));
                const states = spaces.active
                  ? spaces.agentsOf(spaces.active).filter((a) => a.tabId === tab.id).map((a) => a.session.status)
                  : [];
                const state = states.includes("waiting") ? "waiting" : states.includes("busy") ? "busy" : undefined;
                const panes = paneIds(tab.root).length;
                return (
                  <div key={tab.id} className="tab" data-current={current || undefined} data-state={state}>
                    <button
                      type="button"
                      className="tab-main"
                      aria-pressed={current}
                      title={state ? `${label}: ${STATUS[state].label}` : label}
                      onClick={() => {
                        spaces.selectTab(tab.id);
                        showTerminals();
                      }}
                    >
                      <span className="tab-glyph" aria-hidden="true">{state ? STATUS[state].glyph : "›_"}</span>
                      {label}
                      {panes > 1 && <span className="tab-panes">{panes}</span>}
                    </button>
                    <button
                      type="button"
                      className="tab-close"
                      aria-label={`Close terminal tab ${idx + 1}`}
                      onClick={() => spaces.closeTab(tab.id)}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
              <button
                type="button"
                className="tab-add"
                aria-label="New terminal tab"
                title="New terminal tab (⌘T)"
                onClick={openTerminalTab}
              >
                +
              </button>
              <span className="tabbar-spacer" />
              {(["files", "changes"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className="tab-add tab-toggle"
                  aria-pressed={sidePanel === mode}
                  onClick={() => setSidePanel(sidePanel === mode ? null : mode)}
                >
                  <Icon name={mode} size={14} />
                  {mode === "files" ? "Files" : "Changes"}
                </button>
              ))}
            </div>
            <div className="term-area">
              <TerminalStages
                spaces={spaces}
                shown={termVisible}
                drag={spaceDrag.drag}
                onStartPaneDrag={spaceDrag.beginDrag}
                sectionMeta={(s) => SECTION_META[s]}
                renderView={renderSection}
                onPopOutSection={(s) => handleMenuSelect(s)}
              />

              {!spaces.currentTab && (
                <main className="main-stage main-stage--single">
                  <section className="pane">
                    <div className="state-box" aria-live="polite">
                      <h1>No terminals open</h1>
                      <button type="button" className="btn btn--primary" onClick={openTerminalTab}>
                        Open a terminal (⌘T)
                      </button>
                    </div>
                  </section>
                </main>
              )}

              {sidePanel && spaces.currentTab && (
                <FolderPanel mode={sidePanel} cwd={spaces.cwdOf(spaces.active)} onClose={() => setSidePanel(null)} />
              )}
            </div>
          </div>
        )}

        {docked && (
          <section className="dock" aria-label={dockLabel} data-full={dockFull || undefined}>
            {!dockFull && (
              <Splitter
                leftEdge
                label="Resize panel"
                controls="dock"
                value={dockW}
                min={Math.min(360, dockMaxW)}
                max={dockMaxW}
                defaultValue={DEFAULT_WORKBENCH.dockWidth}
                onChange={(dockWidth) => setWb({ dockWidth })}
              />
            )}
            <header className="dock-head">
              <h2 className="dock-title">{dockLabel}</h2>
              {activeHub && activeHub.tabs.length > 1 && (
                <nav className="dock-tabs" aria-label={activeHub.label}>
                  {activeHub.tabs.map((tab) => {
                    const current = section === tab.section;
                    const count = tabCount(tab.section);
                    const waiting = tab.section === "agents" ? agents.waiting : 0;
                    return (
                      <button
                        key={tab.section}
                        type="button"
                        aria-current={current ? "page" : undefined}
                        className="hub-tab"
                        data-current={current || undefined}
                        onClick={() => handleMenuSelect(tab.section)}
                      >
                        {tab.label}
                        {waiting > 0 && (
                          <span className="nav-waiting measured" title={`${waiting} waiting for you`}>
                            ◆ {waiting}
                          </span>
                        )}
                        {count !== undefined && count > 0 && <span className="hub-tab-count measured">{count}</span>}
                      </button>
                    );
                  })}
                </nav>
              )}
              <span className="tabbar-spacer" />
              {isDev && section !== "settings" && (
                <button
                  type="button"
                  className="collapse-btn"
                  aria-pressed={wb.dockMax}
                  aria-label={wb.dockMax ? "Restore beside the terminals (⌘\\)" : "Maximize (⌘\\)"}
                  title={wb.dockMax ? "Restore beside the terminals (⌘\\)" : "Maximize (⌘\\)"}
                  onClick={() => setWb({ dockMax: !wb.dockMax })}
                >
                  {wb.dockMax ? "⤡" : "⤢"}
                </button>
              )}
              {isDev && (
                <button
                  type="button"
                  className="collapse-btn"
                  aria-label="Close panel and show the terminals (⌘J)"
                  title="Close panel and show the terminals (⌘J)"
                  onClick={() => setSection("terminal")}
                >
                  <Icon name="close" size={14} />
                </button>
              )}
            </header>
            <div id="dock" className="stage dock-body">
          {section !== "settings" && renderSection(section)}

          {section === "settings" && dataState === "loading" && (
            <main className="main-stage main-stage--single">
              <section className="pane">
                <div className="state-box" aria-live="polite">
                  <h1>Loading your workspace…</h1>
                  <div className="skeleton-line"></div>
                </div>
              </section>
            </main>
          )}

          {dataState !== "loading" && section === "settings" && (
            <main className="main-stage main-stage--single">
              <section className="pane settings-pane" aria-label="Settings">
                <div className="pane-header">
                  <div>
                    <h1>Settings</h1>
                  </div>
                </div>

                <div className="settings-page">
                  <section className="settings-section">
                    <div className="settings-aside">
                      <h2>Workspace mode</h2>
                      <p>Switch between Developer and Non-Developer views anytime without losing saved data.</p>
                    </div>
                    <div className="settings-body settings-mode-row">
                      <div className="mode-switcher" role="group" aria-label="Workspace mode">
                        <button
                          type="button"
                          aria-pressed={mode === "non-developer"}
                          className={mode === "non-developer" ? "btn btn--primary" : "btn"}
                          onClick={() => switchMode("non-developer")}
                        >
                          Non-Developer
                        </button>
                        <button
                          type="button"
                          aria-pressed={mode === "developer"}
                          className={mode === "developer" ? "btn btn--primary" : "btn"}
                          onClick={() => switchMode("developer")}
                        >
                          Developer
                        </button>
                      </div>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => setRerunOnboarding(true)}
                      >
                        Run setup again
                      </button>
                    </div>
                  </section>

                  <section className="settings-section">
                    <div className="settings-aside">
                      <h2>Features</h2>
                      <p>Turn off what you don’t use. It disappears from the app and stops running in the background.</p>
                    </div>
                    <ul className="settings-body feature-list">
                      {FEATURES.filter((f) => isFeatureAllowedInMode(f.key, mode)).map((f) => (
                        <li key={f.key}>
                         <label className="feature-row">
                          <button
                            type="button"
                            role="switch"
                            className="switch"
                            aria-checked={features[f.key]}
                            aria-labelledby={`feat-${f.key}-name`}
                            aria-describedby={`feat-${f.key}-note`}
                            onClick={() => setFeature(f.key, !features[f.key])}
                          />
                          <div className="feature-text">
                            <span className="feature-name" id={`feat-${f.key}-name`}>{f.label}</span>
                            <span className="feature-note" id={`feat-${f.key}-note`}>
                              {f.what}
                              {f.cost && <><br />{f.cost}</>}
                            </span>
                          </div>
                         </label>
                        </li>
                      ))}
                    </ul>
                  </section>

                  <section className="settings-section">
                    <div className="settings-aside">
                      <h2>Appearance</h2>
                      <p>How the app looks.</p>
                    </div>
                    <div className="settings-body">
              <div className="field-group settings-theme">
                <label className="field-label" htmlFor="theme">
                  Theme
                </label>
                <select
                  id="theme"
                  name="theme"
                  className="input-field"
                  value={theme}
                  onChange={(e) => {
                    setTheme(e.target.value);
                    applyTheme(e.target.value);
                  }}
                >
                  {THEMES.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </div>
                    </div>
                  </section>

                  <section className="settings-section">
                    <div className="settings-aside">
                      <h2>Ticket tracker</h2>
                      <p>Where your tickets come from. Plane is the tracker supported today.</p>
                    </div>
                    <div className="settings-body">
                      {features.tickets ? (
                        <>
                <div className="field-group">
                  <label className="field-label" htmlFor="plane-url">
                    Plane server URL
                  </label>
                  <input
                    id="plane-url"
                    name="plane-url"
                    type="url"
                    autoComplete="url"
                    className="input-field"
                    placeholder="https://plane.example.com"
                    value={planeBaseUrl}
                    onChange={(e) => setPlaneBaseUrl(e.target.value)}
                  />
                  <span className="field-help">
                    Self-hosted: your Plane domain. Cloud: https://api.plane.so
                  </span>
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="plane-slug">
                    Plane workspace slug
                  </label>
                  <input
                    id="plane-slug"
                    name="plane-slug"
                    type="text"
                    autoComplete="organization"
                    className="input-field"
                    value={planeWorkspaceSlug}
                    onChange={(e) => setPlaneWorkspaceSlug(e.target.value)}
                  />
                  <span className="field-help">
                    From your Plane URL: plane.example.com/[slug]/projects
                  </span>
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="plane-project">
                    Plane project
                  </label>
                  <select
                    id="plane-project"
                    name="plane-project"
                    className="input-field"
                    value={planeProjectId}
                    onChange={(e) => setPlaneProjectId(e.target.value)}
                  >
                    <option value="">All projects (first 4)</option>
                    {planeProjectId &&
                      !planeProjects.some((p) => p.id === planeProjectId) && (
                        <option value={planeProjectId}>{planeProjectId}</option>
                      )}
                    {planeProjects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.identifier ? `${p.identifier} · ` : ""}
                        {p.name ?? p.id}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn"
                    onClick={handleLoadPlaneProjects}
                  >
                    Test &amp; load projects
                  </button>
                  <span className="field-help">
                    Uses the URL, slug and token above (or the saved token).
                  </span>
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="plane-token">
                    Plane API token
                  </label>
                  <input
                    id="plane-token"
                    name="plane-token"
                    type="password"
                    autoComplete="off"
                    className="input-field"
                    placeholder="Stored in your keychain"
                    value={planeToken}
                    onChange={(e) => setPlaneToken(e.target.value)}
                  />
                  <span className="field-help">
                    Profile settings, Personal access tokens. Saved in OS
                    keychain.
                  </span>
                </div>
                        </>
                      ) : (
                        <p className="settings-off">Tickets is turned off.</p>
                      )}
                    </div>
                  </section>

                  {isDev && (
                  <section className="settings-section">
                    <div className="settings-aside">
                      <h2>GitHub</h2>
                      <p>Where your pull requests, checks and merges come from.</p>
                    </div>
                    <div className="settings-body">
                      {features.prs ? (
                        <>
                <div className="field-group">
                  <label className="field-label" htmlFor="github-repo">
                    Repository filter
                  </label>
                  <input
                    id="github-repo"
                    name="github-repo"
                    type="text"
                    autoComplete="off"
                    className="input-field"
                    placeholder="owner/repo — empty: all your PRs"
                    value={githubRepo}
                    onChange={(e) => setGithubRepo(e.target.value)}
                  />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="local-repo-path">
                    Local git repository path
                  </label>
                  <input
                    id="local-repo-path"
                    name="local-repo-path"
                    type="text"
                    autoComplete="off"
                    className="input-field"
                    value={localRepoPath}
                    onChange={(e) => setLocalRepoPath(e.target.value)}
                  />
                </div>
                <div className="field-group">
                  <label className="field-label" htmlFor="github-token">
                    GitHub personal access token
                  </label>
                  <input
                    id="github-token"
                    name="github-token"
                    type="password"
                    autoComplete="off"
                    className="input-field"
                    placeholder="Leave empty to use gh auth token"
                    value={githubToken}
                    onChange={(e) => setGithubToken(e.target.value)}
                  />
                  <span className="field-help">
                    Optional. Falls back to the GitHub CLI login (gh auth
                    login) when no token is saved.
                  </span>
                </div>
                        </>
                      ) : (
                        <p className="settings-off">Pull requests is turned off.</p>
                      )}
                    </div>
                  </section>
                  )}

                  <ProvidersSection />

                  {isDev && <HarnessSection />}

                  <MorningCheckSettings check={morningCheck} />

                  <section className="settings-section">
                    <div className="settings-aside">
                      <h2>Calendar</h2>
                      <p>On a Mac, calendars in the Calendar app show up on their own. Add a link or file for any others.</p>
                    </div>
                    <div className="settings-body">
                      {features.meetings ? (
                        <>
                          <div className="field-group">
                            <label className="field-label" htmlFor="calendar-url">
                              Calendar link (iCal / ICS)
                            </label>
                            <input
                              id="calendar-url"
                              name="calendar-url"
                              type="password"
                              autoComplete="off"
                              className="input-field"
                              placeholder="https://calendar.google.com/calendar/ical/…/basic.ics"
                              value={calendarUrl}
                              onChange={(e) => setCalendarUrl(e.target.value)}
                            />
                            <span className="field-help">
                              Google Calendar: Settings, your calendar, Secret address
                              in iCal format. Outlook: Publish calendar, ICS link.
                              Anyone with the link can read the calendar, so it is
                              kept in the OS keychain.
                            </span>
                          </div>
                          <div className="field-group">
                            <label className="field-label" htmlFor="calendar-file">
                              Or import an .ics file
                            </label>
                            <input
                              id="calendar-file"
                              name="calendar-file"
                              type="file"
                              accept=".ics,text/calendar"
                              className="input-field"
                              onChange={(e) => void handleImportCalendar(e.target.files?.[0])}
                            />
                            <span className="field-help">
                              A snapshot: import again to pick up changes.
                            </span>
                          </div>
                        </>
                      ) : (
                        <p className="settings-off">Meetings is turned off.</p>
                      )}
                    </div>
                  </section>

                  {(features.tickets || features.prs || features.meetings) && (
                    <div className="settings-save">
                      <button type="button" className="btn btn--primary" onClick={handleSaveSettings}>
                        Save connection settings
                      </button>
                      <span className="measured" role="status">
                        {settingsStatus || "Saves Ticket tracker, Pull requests and Meetings."}
                      </span>
                    </div>
                  )}
                </div>
              </section>
            </main>
          )}
            </div>
          </section>
        )}
      </div>
      <AgentFooter
        agents={agents}
        showLimits={isDev && features.agents}
        lead={statusLead}
        onOpenAgents={() => handleMenuSelect("agents")}
      />
      <SpaceDragGhost drag={spaceDrag.drag} />
    </div>
    </>
  );
}

// Asset id -> download URL, shared across tickets for this session.
const assetUrls = new Map<string, Promise<string>>();

/** Moves a ticket between the statuses its tracker allows, loaded when the ticket is opened. */
function TicketStatusPicker({
  ticket,
  disabled,
  onMove,
}: {
  ticket: Ticket;
  disabled: boolean;
  onMove: (status: TicketStatus) => void;
}) {
  const [statuses, setStatuses] = useState<TicketStatus[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    setStatuses(null);
    setError("");
    ticketStatuses(ticket.key)
      .then((s) => live && setStatuses(s))
      .catch((err) => live && setError(String(err)));
    return () => {
      live = false;
    };
  }, [ticket.key]);

  // Match by the tracker's name; without one, the first status in the same bucket.
  const current =
    statuses?.find((s) => s.name === ticket.status) ??
    (ticket.status ? undefined : statuses?.find((s) => s.state === ticket.state));
  const label =
    ticket.status || TICKET_GROUPS.find((g) => g.state === ticket.state)?.label || ticket.state;

  return (
    <select
      className="status-select"
      aria-label={`Status of ${ticket.key}`}
      title={error ? `Could not load statuses: ${error}` : "Move to another status"}
      value={current?.id ?? ""}
      disabled={disabled || !statuses}
      onChange={(e) => {
        const next = statuses?.find((s) => s.id === e.target.value);
        if (next && next.id !== current?.id) onMove(next);
      }}
    >
      {!current && <option value="">{statuses || error ? label : `${label}…`}</option>}
      {statuses?.map((s) => (
        <option key={s.id} value={s.id}>
          {s.name}
        </option>
      ))}
    </select>
  );
}

function PlaneImage({ src, ticketUrl }: { src: string; ticketUrl: string }) {
  const [url, setUrl] = useState<string | null>(null);
  // Why it failed, shown so a broken asset endpoint or blocked URL is visible.
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setUrl(null);
    setError(null);
    if (!assetUrls.has(src)) {
      // Drop failures from the cache so a later open can retry.
      const pending = getPlaneAssetUrl(src).catch((err) => {
        assetUrls.delete(src);
        throw err;
      });
      assetUrls.set(src, pending);
    }
    assetUrls.get(src)!.then(setUrl, (err) => setError(String(err)));
  }, [src]);

  if (error) {
    return (
      <a className="ticket-image-fallback" href={ticketUrl} target="_blank" rel="noreferrer">
        Image could not load ({error}) — open the ticket
      </a>
    );
  }
  if (!url) return <div className="ticket-image-fallback">Loading image…</div>;
  return (
    <img
      className="ticket-image"
      src={url}
      alt="Image from the ticket description"
      onError={() => setError(`image URL did not load: ${url.split("?")[0]}`)}
    />
  );
}

/** Ticket description text with `[image:<id>]` lines rendered as images. */
function TicketDescription({ text, ticketUrl }: { text: string; ticketUrl: string }) {
  if (!text) return <p className="ticket-description">No description</p>;
  return (
    <div className="ticket-description">
      {text.split("\n").map((line, idx) => {
        const image = /^\[image:(.+)\]$/.exec(line);
        return image ? (
          <PlaneImage key={idx} src={image[1]} ticketUrl={ticketUrl} />
        ) : (
          <p key={idx}>{line}</p>
        );
      })}
    </div>
  );
}

type TicketView = "assigned" | "backlog" | "active" | "all";
type PrView = "review" | "mine" | "merge" | "all";

/** One sidebar row: icon, label, and optional active count. */
/** One icon in the activity bar; `badge` counts agents waiting on you. */
function ActivityButton(props: {
  icon: IconName;
  label: string;
  /** Its explorer is showing. */
  current: boolean;
  /** Its hub is open in the dock. */
  open?: boolean;
  badge?: number;
  onSelect: () => void;
}) {
  const waiting = props.badge !== undefined && props.badge > 0;
  return (
    <button
      type="button"
      className="activity-btn"
      data-current={props.current || undefined}
      data-open={props.open || undefined}
      aria-pressed={props.current}
      aria-label={waiting ? `${props.label}, ${props.badge} waiting for you` : props.label}
      title={props.label}
      onClick={props.onSelect}
    >
      <Icon name={props.icon} size={18} />
      {waiting && <span className="activity-badge measured">{props.badge}</span>}
    </button>
  );
}

function NavItem(props: {
  icon: IconName;
  label: string;
  count?: number;
  waitingCount?: number;
  current: boolean;
  collapsed: boolean;
  /** Something here needs the user (e.g. an agent waiting for input). */
  attention?: boolean;
  onSelect: () => void;
  onDragPointerDown?: (e: React.PointerEvent) => void;
}) {
  const showWaiting = props.waitingCount !== undefined && props.waitingCount > 0;
  const showCount = props.count !== undefined && props.count > 0;
  return (
    <div
      className="nav-item"
      data-current={props.current || undefined}
      data-attention={props.attention || undefined}
    >
      <button
        type="button"
        className="nav-item-main"
        aria-current={props.current ? "page" : undefined}
        data-draggable={props.onDragPointerDown ? "true" : undefined}
        title={props.collapsed ? props.label : props.onDragPointerDown ? `Click to open, or drag onto a Space` : undefined}
        onPointerDown={props.onDragPointerDown}
        onClick={props.onSelect}
      >
        <span className="nav-glyph">
          <Icon name={props.icon} size={15} />
        </span>
        <span className="nav-label">{props.label}</span>
        {showWaiting && (
          <span className="nav-waiting measured" title={`${props.waitingCount} waiting for you`}>
            ◆ {props.waitingCount}
          </span>
        )}
        {showCount && (
          <span className="nav-count measured">{props.count}</span>
        )}
      </button>
    </div>
  );
}

/** Sync button placed in a queue's own pane header rather than inside sidebar nav rows. */
function PaneRefresh(props: {
  label: string;
  refreshing?: boolean;
  disabled?: boolean;
  onRefresh: () => void;
}) {
  return (
    <button
      type="button"
      className="refresh-btn"
      aria-label={`Refresh ${props.label}`}
      title={`Refresh ${props.label}`}
      disabled={props.disabled}
      data-spinning={props.refreshing || undefined}
      onClick={props.onRefresh}
    >
      <Icon name="refresh" size={14} />
    </button>
  );
}


type Layout = {
  sidebarCollapsed: boolean;
  buildCollapsed: boolean;
  detailFocused: boolean;
  sidebarWidth: number;
  listWidth: number;
};

const DEFAULT_LAYOUT: Layout = {
  sidebarCollapsed: false, // the explorer column beside the activity bar
  buildCollapsed: false,
  detailFocused: false,
  sidebarWidth: 224,
  listWidth: 380,
};

const LAYOUT_KEY = "panguyuban.layout";

/** Sidebar/list sizes and collapse/focus toggles, remembered on this machine. */
function useLayout(): [Layout, (patch: Partial<Layout>) => void] {
  const [layout, setLayoutState] = useState<Layout>(() => {
    try {
      return { ...DEFAULT_LAYOUT, ...JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "{}") };
    } catch {
      return DEFAULT_LAYOUT;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
    } catch {
      // storage unavailable: layout just resets next launch
    }
  }, [layout]);
  return [layout, (patch) => setLayoutState((l) => ({ ...l, ...patch }))];
}

/** What the explorer column lists: the terminals' Spaces tree, or one hub's views and items. */
type Activity = "terminal" | HubKey;

type Workbench = {
  activity: Activity;
  /** Width of the hub docked to the right of the terminals. */
  dockWidth: number;
  /** The docked hub takes the whole centre; terminals stay mounted underneath. */
  dockMax: boolean;
};

const DEFAULT_WORKBENCH: Workbench = { activity: "terminal", dockWidth: 600, dockMax: false };
const WORKBENCH_KEY = "panguyuban.workbench";

/** Explorer activity and dock size, remembered on this machine (a new key; panguyuban.layout keeps its shape). */
function useWorkbench(): [Workbench, (patch: Partial<Workbench>) => void] {
  const [wb, setWbState] = useState<Workbench>(() => {
    try {
      return { ...DEFAULT_WORKBENCH, ...JSON.parse(localStorage.getItem(WORKBENCH_KEY) ?? "{}") };
    } catch {
      return DEFAULT_WORKBENCH;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(WORKBENCH_KEY, JSON.stringify(wb));
    } catch {
      // storage unavailable: the workbench just resets next launch
    }
  }, [wb]);
  return [wb, (patch) => setWbState((w) => ({ ...w, ...patch }))];
}

/**
 * Drag handle on the right edge of a pane (WAI-ARIA window splitter): drag or
 * arrow keys resize, Home/End jump to min/max, Enter or double-click resets.
 */
function Splitter(props: {
  label: string;
  controls: string;
  value: number;
  min: number;
  max: number;
  defaultValue: number;
  onChange: (value: number) => void;
  /** The handle sits on the pane's left edge, so dragging left grows it. */
  leftEdge?: boolean;
}) {
  const { value, min, max, defaultValue, onChange } = props;
  const dir = props.leftEdge ? -1 : 1;
  const clamp = (v: number) => Math.round(Math.min(max, Math.max(min, v)));

  function handlePointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    const handle = e.currentTarget;
    const startX = e.clientX;
    const startValue = value;
    handle.setPointerCapture(e.pointerId);
    document.documentElement.dataset.resizing = "true";
    const move = (ev: PointerEvent) => onChange(clamp(startValue + dir * (ev.clientX - startX)));
    const up = () => {
      delete document.documentElement.dataset.resizing;
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const step = e.shiftKey ? 64 : 16;
    const next: Record<string, number> = {
      ArrowLeft: value - dir * step,
      ArrowRight: value + dir * step,
      Home: min,
      End: max,
      Enter: defaultValue,
    };
    if (e.key in next) {
      e.preventDefault();
      onChange(clamp(next[e.key]));
    }
  }

  return (
    <div
      className="splitter"
      data-edge={props.leftEdge ? "left" : undefined}
      role="separator"
      aria-orientation="vertical"
      aria-label={props.label}
      aria-controls={props.controls}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      title={`${props.label} (double-click to reset)`}
      onPointerDown={handlePointerDown}
      onKeyDown={handleKeyDown}
      onDoubleClick={() => onChange(defaultValue)}
    />
  );
}

/** Toggles the detail pane between split view and full width. */
function FocusButton({
  layout,
  setLayout,
}: {
  layout: Layout;
  setLayout: (patch: Partial<Layout>) => void;
}) {
  const label = layout.detailFocused ? "Show list" : "Expand detail";
  return (
    <button
      type="button"
      className="collapse-btn"
      aria-pressed={layout.detailFocused}
      aria-label={label}
      title={label}
      onClick={() => setLayout({ detailFocused: !layout.detailFocused })}
    >
      {layout.detailFocused ? "⤡" : "⤢"}
    </button>
  );
}
