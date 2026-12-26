import { Channel } from "@tauri-apps/api/core";
import type {
  BodyPayload,
  CollectionMeta,
  FolderMeta,
  ImportedCollectionPayload,
  ReadItemResult,
  RequestFile,
  WorkspaceTree,
} from "./requests_types";
import type { Mapping, MappingFile, PatternRule, PatternTest, ServiceMap } from "./service_map_logic";

export type TicketState =
  | "Backlog"
  | "Todo"
  | "InProgress"
  | "InReview"
  | "Done"
  | "Cancelled";

export interface Ticket {
  id: string;
  key: string;
  title: string;
  description: string;
  state: TicketState;
  /** The tracker's own name for the status ("In Review"); empty when it did not say. */
  status: string;
  assignee: string | null;
  priority: string | null;
  updated_at: string;
  url: string;
  assigned_to_me: boolean;
}

export type ReviewState = "ReviewRequired" | "Approved" | "ChangesRequested";

export type CiState =
  | "Pending"
  | { Passing: { passed: number; total: number } }
  | { Failing: { failed: number; total: number } };

export interface PullRequest {
  repo: string;
  number: number;
  title: string;
  author: string;
  source_branch: string;
  target_branch: string;
  mergeable: boolean;
  additions: number;
  deletions: number;
  review_state: ReviewState;
  ci_state: CiState;
  linked_ticket_key: string | null;
  diff_preview: string[];
  url: string;
  review_requested: boolean;
}

export interface WorkspaceConfig {
  issue_provider: string;
  plane_base_url: string;
  plane_workspace_slug: string;
  plane_project_id: string;
  git_provider: string;
  github_api_url: string;
  github_repo: string;
  local_repo_path: string;
}

export interface DashboardPayload {
  tickets: Ticket[];
  pull_requests: PullRequest[];
  config: WorkspaceConfig;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: {
      invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
    };
  }
}

// Outside the desktop app (plain browser) there is no backend: start empty.
let fallbackState: DashboardPayload = {
  tickets: [],
  pull_requests: [],
  config: {
    issue_provider: "plane.so",
    plane_base_url: "https://api.plane.so",
    plane_workspace_slug: "",
    plane_project_id: "",
    git_provider: "github",
    github_api_url: "https://api.github.com",
    github_repo: "",
    local_repo_path: ".",
  },
};

export async function getDashboardState(): Promise<DashboardPayload> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<DashboardPayload>(
      "get_dashboard_state"
    );
  }
  return structuredClone(fallbackState);
}

export async function syncProviders(): Promise<DashboardPayload> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<DashboardPayload>("sync_providers");
  }
  return structuredClone(fallbackState);
}

/** Refreshes one provider only: "sync_plane" or "sync_github". */
export async function syncOne(
  command: "sync_plane" | "sync_github"
): Promise<DashboardPayload> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<DashboardPayload>(command);
  }
  return structuredClone(fallbackState);
}

export async function getPrDiff(repo: string, prNumber: number): Promise<string[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<string[]>("get_pr_diff", {
      repo,
      prNumber,
    });
  }
  return [];
}

export async function startTicketBranch(ticketKey: string, repoPath?: string): Promise<string> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<string>("start_ticket_branch", {
      ticketKey,
      repoPath: repoPath || null,
    });
  }
  const ticket = fallbackState.tickets.find((t) => t.key === ticketKey);
  if (ticket) {
    ticket.state = "InProgress";
  }
  return `feat/${ticketKey.toLowerCase()}`;
}

export async function transitionTicketState(
  ticketKey: string,
  nextState: TicketState
): Promise<Ticket> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<Ticket>(
      "transition_ticket_state",
      { ticketKey, nextState }
    );
  }
  const ticket = fallbackState.tickets.find((t) => t.key === ticketKey);
  if (!ticket) {
    throw new Error(`Ticket ${ticketKey} not found`);
  }
  ticket.state = nextState;
  return structuredClone(ticket);
}

/** A status a ticket can move to, named the way its tracker names it. */
export interface TicketStatus {
  id: string;
  name: string;
  state: TicketState;
}

/** The statuses this ticket can move to: a project's states in Plane, allowed transitions in Jira. */
export async function ticketStatuses(ticketKey: string): Promise<TicketStatus[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<TicketStatus[]>("ticket_statuses", { ticketKey });
  }
  const names: [TicketState, string][] = [
    ["Backlog", "Backlog"],
    ["Todo", "Todo"],
    ["InProgress", "In progress"],
    ["InReview", "In review"],
    ["Done", "Done"],
    ["Cancelled", "Cancelled"],
  ];
  return names.map(([state, name]) => ({ id: state, name, state }));
}

export async function moveTicket(ticketKey: string, statusId: string): Promise<Ticket> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<Ticket>("move_ticket", { ticketKey, statusId });
  }
  return transitionTicketState(ticketKey, statusId as TicketState);
}

export async function approvePr(
  repo: string,
  prNumber: number
): Promise<PullRequest> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<PullRequest>("approve_pr", {
      repo,
      prNumber,
    });
  }
  const pr = fallbackState.pull_requests.find(
    (p) => p.repo === repo && p.number === prNumber
  );
  if (!pr) {
    throw new Error(`PR #${prNumber} not found`);
  }
  pr.review_state = "Approved";
  return structuredClone(pr);
}

export async function mergePrAndCloseTicket(
  repo: string,
  prNumber: number,
  ticketKey: string | null
): Promise<DashboardPayload> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<DashboardPayload>(
      "merge_pr_and_close_ticket",
      { repo, prNumber, ticketKey }
    );
  }
  fallbackState.pull_requests = fallbackState.pull_requests.filter(
    (pr) => !(pr.repo === repo && pr.number === prNumber)
  );
  if (ticketKey) {
    const ticket = fallbackState.tickets.find((t) => t.key === ticketKey);
    if (ticket) {
      ticket.state = "Done";
    }
  }
  return structuredClone(fallbackState);
}

export async function saveWorkspaceConfig(
  config: WorkspaceConfig,
  planeToken?: string,
  githubToken?: string,
  calendarUrl?: string
): Promise<WorkspaceConfig> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<WorkspaceConfig>(
      "save_workspace_config",
      { config, planeToken, githubToken, calendarUrl }
    );
  }
  fallbackState.config = structuredClone(config);
  return structuredClone(fallbackState.config);
}

export interface PlaneProject {
  id: string;
  identifier: string | null;
  name: string | null;
}

export async function listPlaneProjects(
  baseUrl: string,
  workspaceSlug: string,
  planeToken?: string
): Promise<PlaneProject[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<PlaneProject[]>(
      "list_plane_projects",
      { baseUrl, workspaceSlug, planeToken }
    );
  }
  return [];
}

/** Download URL for an image in a Plane ticket description (asset id or URL). */
export async function getPlaneAssetUrl(assetId: string): Promise<string> {
  if (/^https?:\/\//.test(assetId)) return assetId;
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<string>("get_plane_asset_url", {
      assetId,
    });
  }
  throw new Error("Images need the desktop app");
}

// ---------- Agents (local Claude Code / Antigravity sessions) ----------

export type AgentStatus = "busy" | "waiting" | "idle";

export interface SubAgent {
  id: string;
  description: string;
  agent_type: string;
  started_ms: number;
  last_active_ms: number;
  finished: boolean;
  input_tokens: number;
  output_tokens: number;
}

export interface AgentSession {
  harness: "claude" | "antigravity";
  session_id: string;
  pid: number;
  /** The process group it runs in; matches a terminal pane's foreground group. */
  pgid: number;
  cwd: string;
  name: string;
  status: AgentStatus;
  started_ms: number;
  status_since_ms: number;
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  subagents: SubAgent[];
}

export interface TokenWindow {
  input: number;
  output: number;
  cache_write: number;
  cache_read: number;
  effective: number;
  oldest_ms: number | null;
}

export interface QuotaWindow {
  used_pct: number;
  resets_at_ms: number | null;
}

export interface QuotaGroup {
  name: string;
  five_hour: QuotaWindow | null;
  week: QuotaWindow | null;
}

export interface Quota {
  five_hour: QuotaWindow | null;
  week: QuotaWindow | null;
  groups: QuotaGroup[];
}

export interface UsageReport {
  harness: "claude" | "antigravity";
  five_hour: TokenWindow;
  today: TokenWindow;
  week: TokenWindow;
  quota: Quota | null;
}

export async function agentSessions(): Promise<AgentSession[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<AgentSession[]>("agent_sessions");
  }
  return [];
}

export async function agentUsage(): Promise<UsageReport[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<UsageReport[]>("agent_usage");
  }
  return [];
}

export async function revealAgent(pid: number, cwd: string): Promise<void> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<void>("reveal_agent", { pid, cwd });
  }
}

/** Ends the session's process. The backend only accepts pids of live tracked sessions. */
export async function killAgent(pid: number): Promise<void> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<void>("kill_agent", { pid });
  }
}

export async function openAgentFolder(cwd: string): Promise<void> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<void>("open_agent_folder", { cwd });
  }
}

// ---------- Guided builder (real agent for the PRD interview) ----------

export interface HarnessStatus {
  harness: "claude" | "antigravity";
  available: boolean;
}

export interface InterviewTurnArgs {
  projectId: string;
  projectName: string;
  client: string;
  author: string;
  harness: string;
  model: string | null;
  transcript: { from: "agent" | "user"; text: string }[];
}

export interface InterviewTurnResult {
  message: string;
  prd: string | null;
  prd_path: string | null;
}

/** Which agent command-line tools are installed. Empty outside the desktop app. */
export async function builderAgents(): Promise<HarnessStatus[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<HarnessStatus[]>("builder_agents");
  }
  return [];
}

/** Every model an agent tool offers. Empty outside the desktop app. */
export async function builderModels(harness: string): Promise<{ id: string; label: string }[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<{ id: string; label: string }[]>("builder_models", { harness });
  }
  return [];
}

export async function builderInterviewTurn(args: InterviewTurnArgs): Promise<InterviewTurnResult> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<InterviewTurnResult>("builder_interview_turn", { args });
  }
  throw new Error("A real agent needs the desktop app");
}

/** Overwrites prd.md for a prototype (used when the user approves it). */
export async function builderSavePrd(args: {
  projectId: string;
  projectName: string;
  content: string;
  /** Which document in the prototype's folder to write. Defaults to prd.md. */
  file?: "prd.md" | "handover.md";
}): Promise<string> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<string>("builder_save_prd", { args });
  }
  throw new Error("Saving needs the desktop app");
}

export interface StepPlan {
  id: string;
  size: "small" | "hard";
  needs_engineer: boolean;
  reason: string;
}

export interface BuildPlan {
  summary: string;
  steps: StepPlan[];
}

/** Has the agent size each step of the approved PRD and flag the ones an engineer must clear. */
export async function builderPlan(args: {
  projectId: string;
  projectName: string;
  harness: string;
  model: string | null;
  prd: string;
}): Promise<BuildPlan> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<BuildPlan>("builder_plan", { args });
  }
  throw new Error("A real agent needs the desktop app");
}

export type ReviewRole = "engineer" | "ux" | "qa" | "contrarian" | "leader";

export interface Finding {
  severity: "blocker" | "suggestion";
  step: string | null;
  text: string;
}

export interface RoleReview {
  role: ReviewRole;
  findings: Finding[];
  verdict: string;
  fixes: string;
}

/** Runs one reviewer's turn over the PRD. Nothing is saved. */
export async function builderReviewStep(args: {
  projectId: string;
  projectName: string;
  harness: string;
  model: string | null;
  role: ReviewRole;
  prd: string;
  earlier: RoleReview[];
}): Promise<RoleReview> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<RoleReview>("builder_review_step", { args });
  }
  throw new Error("A real agent needs the desktop app");
}

export interface DesignResult {
  message: string;
  html: string;
  path: string | null;
}

/** Has the agent propose the HTML mock-up for an approved PRD, or revise the current one. */
export async function builderDesign(args: {
  projectId: string;
  projectName: string;
  harness: string;
  model: string | null;
  prd: string;
  current: string | null;
  changes: string[];
}): Promise<DesignResult> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<DesignResult>("builder_design", { args });
  }
  throw new Error("A real agent needs the desktop app");
}

/**
 * Starts the user's login shell on a PTY and returns its id. With `session`, the shell runs in a
 * tmux session of that name when tmux exists; `attached` says it was already running.
 */
export async function termOpen(
  cols: number,
  rows: number,
  cwd: string,
  session?: string,
): Promise<{ id: number; attached: boolean }> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<{ id: number; attached: boolean }>("term_open", { cols, rows, cwd, session });
  }
  throw new Error("The terminal needs the desktop app");
}

/** Ends a tmux session (the pane was closed by the user); no-op without the desktop app. */
export async function termKillSession(name: string): Promise<void> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<void>("term_kill_session", { name });
  }
}

/** tmux sessions still running, with their folders; empty without the desktop app or tmux. */
export async function termSessions(): Promise<{ name: string; cwd: string }[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<{ name: string; cwd: string }[]>("term_sessions");
  }
  return [];
}

// The rest only run after termOpen succeeded, so Tauri is there.

/** Waits for the next shell output; an empty buffer means the shell exited. */
export function termRead(id: number): Promise<ArrayBuffer> {
  return window.__TAURI_INTERNALS__!.invoke<ArrayBuffer>("term_read", { id });
}

export function termWrite(id: number, data: string): Promise<void> {
  return window.__TAURI_INTERNALS__!.invoke<void>("term_write", { id, data });
}

export function termResize(id: number, cols: number, rows: number): Promise<void> {
  return window.__TAURI_INTERNALS__!.invoke<void>("term_resize", { id, cols, rows });
}

export function termClose(id: number): Promise<void> {
  return window.__TAURI_INTERNALS__!.invoke<void>("term_close", { id });
}

export interface TermInfo {
  command: string;
  cwd: string;
  /** The foreground process group, to tell which agent runs in the pane. */
  pgid: number;
}

/** The pane's foreground program and folder, for its header. */
export function termInfo(id: number): Promise<TermInfo> {
  return window.__TAURI_INTERNALS__!.invoke<TermInfo>("term_info", { id });
}

/** Opens a web link, file:// URL, or local file/folder path clicked in a terminal pane. */
export async function termOpenTarget(target: string, cwd: string): Promise<void> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<void>("term_open_target", { target, cwd });
  }
  if (/^https?:\/\//.test(target)) {
    window.open(target, "_blank", "noreferrer");
  }
}

export interface SpaceStatus {
  path: string;
  branch: string | null;
  ahead: number;
  behind: number;
  github_repo: string | null;
}

/** Git state of each folder (`~` allowed). Empty outside the desktop app. */
export async function spaceStatus(paths: string[]): Promise<SpaceStatus[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<SpaceStatus[]>("space_status", { paths });
  }
  return [];
}

export interface DirEntry {
  name: string;
  is_dir: boolean;
}

// Folder panel calls only run in the desktop app (the panel sits beside a terminal).

/** One folder level, folders first (`~` allowed). */
export function folderList(path: string): Promise<DirEntry[]> {
  return window.__TAURI_INTERNALS__!.invoke<DirEntry[]>("folder_list", { path });
}

/** A text file's contents; rejects for binary or very large files. */
export function folderReadFile(path: string): Promise<string> {
  return window.__TAURI_INTERNALS__!.invoke<string>("folder_read_file", { path });
}

/** Uncommitted changes (edits since HEAD plus new files) as unified diff lines. */
export function folderChanges(path: string): Promise<string[]> {
  return window.__TAURI_INTERNALS__!.invoke<string[]>("folder_changes", { path });
}

export interface KnowledgeDocEntry {
  rel_path: string;
  name: string;
  size: number;
  modified_ms: number;
}

/** Markdown knowledge docs strictly inside a single project folder. */
export function knowledgeListDocs(path: string): Promise<KnowledgeDocEntry[]> {
  if (!window.__TAURI_INTERNALS__?.invoke) return Promise.resolve([]);
  return window.__TAURI_INTERNALS__.invoke<KnowledgeDocEntry[]>("knowledge_list_docs", { path });
}

export interface HttpRequest {
  request_id?: string;
  method: string;
  url: string;
  headers: [string, string][];
  body?: string;
  body_payload?: BodyPayload;
}

export interface HttpResponse {
  status: number;
  status_text: string;
  headers: [string, string][];
  /** First 2 MB only; `truncated` says whether more was dropped. */
  body: string;
  size: number;
  truncated: boolean;
  elapsed_ms: number;
  final_url: string;
}

const NEEDS_DESKTOP = "Providers need the desktop app";

/** Models a provider offers; the key is read from the keychain in Rust. Rejects with the reason. */
export async function providerModels(id: string, baseUrl: string): Promise<{ id: string; label: string }[]> {
  if (!window.__TAURI_INTERNALS__?.invoke) throw NEEDS_DESKTOP;
  return window.__TAURI_INTERNALS__.invoke<{ id: string; label: string }[]>("provider_models", { id, baseUrl });
}

export async function providerSetKey(id: string, key: string): Promise<void> {
  if (!window.__TAURI_INTERNALS__?.invoke) throw NEEDS_DESKTOP;
  return window.__TAURI_INTERNALS__.invoke<void>("provider_set_key", { id, key });
}

export async function providerDeleteKey(id: string): Promise<void> {
  if (!window.__TAURI_INTERNALS__?.invoke) return;
  return window.__TAURI_INTERNALS__.invoke<void>("provider_delete_key", { id });
}

/** Whether a key is saved. The key itself never comes back to the UI. */
export async function providerHasKey(id: string): Promise<boolean> {
  if (!window.__TAURI_INTERNALS__?.invoke) return false;
  return window.__TAURI_INTERNALS__.invoke<boolean>("provider_has_key", { id });
}

/** Sends a request from Rust (no CORS); rejects on network or URL errors. */
export function sendHttp(request: HttpRequest): Promise<HttpResponse> {
  if (!window.__TAURI_INTERNALS__?.invoke) {
    return Promise.reject(new Error("HTTP client requires the desktop app"));
  }
  return window.__TAURI_INTERNALS__.invoke<HttpResponse>("send_http", { request });
}

export async function cancelHttp(requestId: string): Promise<boolean> {
  if (!window.__TAURI_INTERNALS__?.invoke) return false;
  return window.__TAURI_INTERNALS__.invoke<boolean>("cancel_http", { requestId });
}

export async function requestsLoadWorkspace(root: string): Promise<WorkspaceTree> {
  if (!window.__TAURI_INTERNALS__?.invoke) {
    return { root, collections: [] };
  }
  return window.__TAURI_INTERNALS__.invoke<WorkspaceTree>("requests_load_workspace", { root });
}

export async function requestsReadItem(root: string, relPath: string): Promise<ReadItemResult> {
  if (!window.__TAURI_INTERNALS__?.invoke) {
    throw new Error("Reading saved requests requires the desktop app");
  }
  return window.__TAURI_INTERNALS__.invoke<ReadItemResult>("requests_read_item", { root, relPath });
}

export async function requestsWriteItem(
  root: string,
  relPath: string,
  item: RequestFile,
  expectedHash: string | null,
  force = false
): Promise<string> {
  if (!window.__TAURI_INTERNALS__?.invoke) return "browser-preview";
  return window.__TAURI_INTERNALS__.invoke<string>("requests_write_item", {
    root,
    relPath,
    item,
    expectedHash,
    force,
  });
}

export async function requestsWriteMeta(
  root: string,
  relPath: string,
  meta: CollectionMeta | FolderMeta
): Promise<void> {
  if (!window.__TAURI_INTERNALS__?.invoke) return;
  return window.__TAURI_INTERNALS__.invoke<void>("requests_write_meta", { root, relPath, meta });
}

export async function requestsCreateFolder(
  root: string,
  parentRelPath: string,
  slug: string,
  isCollection: boolean,
  meta: CollectionMeta | FolderMeta
): Promise<string> {
  if (!window.__TAURI_INTERNALS__?.invoke) return slug;
  return window.__TAURI_INTERNALS__.invoke<string>("requests_create_folder", {
    root,
    parentRelPath,
    slug,
    isCollection,
    meta,
  });
}

export async function requestsImportCollection(
  root: string,
  slug: string,
  tree: ImportedCollectionPayload,
  mode: "copy" | "replace"
): Promise<string> {
  if (!window.__TAURI_INTERNALS__?.invoke) return slug;
  return window.__TAURI_INTERNALS__.invoke<string>("requests_import_collection", {
    root,
    slug,
    tree,
    mode,
  });
}

export async function requestsDeletePath(root: string, relPath: string): Promise<void> {
  if (!window.__TAURI_INTERNALS__?.invoke) return;
  return window.__TAURI_INTERNALS__.invoke<void>("requests_delete_path", { root, relPath });
}

export async function requestsMoveItem(
  root: string,
  fromRelPath: string,
  toDirRelPath: string
): Promise<string> {
  if (!window.__TAURI_INTERNALS__?.invoke) return `${toDirRelPath}/${fromRelPath}`;
  return window.__TAURI_INTERNALS__.invoke<string>("requests_move_item", {
    root,
    fromRelPath,
    toDirRelPath,
  });
}

export async function pickLocalPath(kind: "file" | "folder"): Promise<string | null> {
  if (!window.__TAURI_INTERNALS__?.invoke) return null;
  return window.__TAURI_INTERNALS__.invoke<string | null>("pick_local_path", { kind });
}

const DATA_PREFIX = "panguyuban.data.";

/** A saved document from the app database ("builder" or "requests"); null if none yet. */
export async function appDataGet(key: string): Promise<string | null> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<string | null>("app_data_get", { key });
  }
  try {
    return window.localStorage.getItem(DATA_PREFIX + key);
  } catch {
    return null;
  }
}

export async function appDataSet(key: string, value: string): Promise<void> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<void>("app_data_set", { key, value });
  }
  try {
    window.localStorage.setItem(DATA_PREFIX + key, value);
  } catch {
    /* storage unavailable: the session still works, it just is not kept */
  }
}

export interface CalendarEvent {
  id: string;
  title: string;
  start_ms: number;
  end_ms: number;
  all_day: boolean;
  calendar: string;
  location: string | null;
  join_url: string | null;
}

/** Meetings overlapping [fromMs, toMs) from the Mac's Calendar app and any ICS link
 * or imported .ics file, sorted by start. */
export async function calendarEvents(fromMs: number, toMs: number): Promise<CalendarEvent[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<CalendarEvent[]>("calendar_events", { fromMs, toMs });
  }
  return [];
}

/** Keeps a copy of an .ics file's text as the imported calendar; returns how many events it has. */
export async function importCalendar(ics: string): Promise<number> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<number>("import_calendar", { ics });
  }
  return (ics.match(/^BEGIN:VEVENT/gm) ?? []).length;
}

export async function openMeeting(url: string): Promise<void> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<void>("open_meeting", { url });
  }
  window.open(url, "_blank", "noreferrer");
}

export interface MemoryTarget {
  id: string;
  label: string;
  path: string;
  state: "in_sync" | "out_of_date" | "not_written" | "not_installed" | "too_long" | "busy" | "error";
  detail: string | null;
  length: number | null;
  limit: number | null;
  /** The agent's file holds the managed block. */
  written: boolean;
}

/** Where the note stands in each agent's instruction file. Empty outside the desktop app. */
export async function memoryStatus(text: string): Promise<MemoryTarget[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<MemoryTarget[]>("memory_status", { text });
  }
  return [];
}

/** Writes the note into the listed agents' files and returns every agent's status. */
export async function memorySync(text: string, targets: string[]): Promise<MemoryTarget[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<MemoryTarget[]>("memory_sync", { text, targets });
  }
  return [];
}

/** Takes the note out of one agent's file. */
export function memoryRemove(target: string): Promise<MemoryTarget> {
  return window.__TAURI_INTERNALS__!.invoke<MemoryTarget>("memory_remove", { target });
}

/** Which agent commands (claude, codex, agy, hermes) are on PATH. Empty outside the desktop app. */
export async function agentClis(): Promise<{ id: string; available: boolean }[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<{ id: string; available: boolean }[]>("agent_clis");
  }
  return [];
}

export type TaskEvent =
  | { kind: "step"; tool: string; summary: string; ok: boolean }
  | { kind: "message"; text: string };

export interface BuildStoryResult {
  message: string;
  steps: number;
  stopped: null | "maxSteps" | "timedOut" | "cancelled";
  html: string | null;
}

/** Has the agent build one step into app/index.html, streaming each tool step as it happens. */
export async function builderBuildStory(
  args: {
    projectId: string;
    projectName: string;
    harness: string;
    agentLabel: string;
    model: string | null;
    prd: string;
    storyId: string;
  },
  onEvent: (e: TaskEvent) => void
): Promise<BuildStoryResult> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    const channel = new Channel<TaskEvent>();
    channel.onmessage = onEvent;
    return window.__TAURI_INTERNALS__.invoke<BuildStoryResult>("builder_build_story", { args, onEvent: channel });
  }
  throw new Error("Building needs the desktop app");
}

/** Stops the build running for this project; false when none was running. */
export async function builderStopBuild(projectId: string): Promise<boolean> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<boolean>("builder_stop_build", { projectId });
  }
  return false;
}

export interface HarnessSessionView {
  session: {
    id: string;
    labelEn: string;
    writePaths: string[];
    tools: string[];
    hooks: string[];
    maxSteps: number;
    timeoutMinutes: number;
  };
  tools: string[];
  hooks: string[];
  maxSteps: number;
  timeoutMinutes: number;
}

export async function builderHarnessSettings(): Promise<HarnessSessionView[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<HarnessSessionView[]>("builder_harness_settings");
  }
  return [];
}

/** `null` resets the session to the registry values. */
export async function builderSaveHarnessSettings(
  sessionId: string,
  settings: { tools: string[]; hooks: string[]; maxSteps: number; timeoutMinutes: number } | null,
): Promise<HarnessSessionView[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<HarnessSessionView[]>("builder_save_harness_settings", { sessionId, settings });
  }
  return [];
}

export async function installPangu(): Promise<string> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<string>("install_pangu");
  }
  throw new Error("Only available in the desktop app");
}

/** The link path when `pangu` is installed from this app; null otherwise (and outside the app). */
export async function panguStatus(): Promise<string | null> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<string | null>("pangu_status");
  }
  return null;
}

export interface RosterTargetStatus {
  id: string;
  label: string;
  path: string;
  state: "in_sync" | "out_of_date" | "not_written" | "not_installed" | "error";
  detail: string | null;
  written: boolean;
}

export interface RosterSyncSpec {
  slug: string;
  trigger: string;
  model: string;
  tools: string;
  prompt: string;
}

export async function rosterStatus(spec: RosterSyncSpec): Promise<RosterTargetStatus[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<RosterTargetStatus[]>("roster_status", { spec });
  }
  return [];
}

export async function rosterSync(spec: RosterSyncSpec, targets: string[]): Promise<RosterTargetStatus[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<RosterTargetStatus[]>("roster_sync", { spec, targets });
  }
  return [];
}

export async function rosterRemove(slug: string): Promise<void> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<void>("roster_remove", { slug });
  }
}

export interface ContainerItem {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ports: number[];
  raw_ports: string;
  compose_project: string | null;
  cli: "docker" | "podman";
}

export interface PortItem {
  pid: number;
  ppid: number;
  name: string;
  command: string;
  ports: number[];
  cwd: string | null;
  cpu_percent: number;
  memory_mb: number;
  elapsed: string;
}

export interface RuntimeSnapshot {
  backend: string;
  engine_running: boolean;
  container_error: string | null;
  containers: ContainerItem[];
  ports: PortItem[];
}

export type ContainerAction = "start" | "stop" | "restart";

export async function runtimeSnapshot(): Promise<RuntimeSnapshot> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<RuntimeSnapshot>("runtime_snapshot");
  }
  return {
    backend: "None",
    engine_running: false,
    container_error: null,
    containers: [],
    ports: [],
  };
}

export async function runContainerAction(
  id: string,
  cli: "docker" | "podman",
  action: ContainerAction
): Promise<void> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<void>("container_action", { id, cli, action });
  }
}

export async function killPortProcess(pid: number, force = false): Promise<void> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<void>("kill_port_process", { pid, force });
  }
}

export async function openLocalPort(port: number): Promise<void> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<void>("open_local_port", { port });
  }
  window.open(`http://localhost:${port}`, "_blank", "noopener,noreferrer");
}

// ---------- Morning check (daily Node.js security summary) ----------

export type MorningCheckHarness = "claude" | "antigravity";

export interface MorningCheckConfig {
  enabled: boolean;
  harness: MorningCheckHarness;
  /** Local 24-hour time "HH:MM", e.g. "08:00". */
  time: string;
}

export interface NodeAdvisoryItem {
  cve: string;
  severity: string;
  title: string;
  affected: string;
  patched: string;
}

export interface MorningCheckResult {
  runDate: string;
  checkedAtMs: number;
  harness: string;
  headline: string;
  summary: string;
  latestReleases: string[];
  advisories: NodeAdvisoryItem[];
  error: string | null;
}

export interface MorningCheckState {
  config: MorningCheckConfig;
  lastResult: MorningCheckResult | null;
}

const DEFAULT_MORNING_CHECK: MorningCheckState = {
  config: { enabled: true, harness: "claude", time: "08:00" },
  lastResult: null,
};

export async function morningCheckState(): Promise<MorningCheckState> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<MorningCheckState>("morning_check_state");
  }
  return DEFAULT_MORNING_CHECK;
}

export async function morningCheckSaveConfig(
  config: MorningCheckConfig
): Promise<MorningCheckState> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<MorningCheckState>(
      "morning_check_save_config",
      { config }
    );
  }
  return { ...DEFAULT_MORNING_CHECK, config };
}

export async function morningCheckRun(): Promise<MorningCheckState> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<MorningCheckState>("morning_check_run");
  }
  throw new Error("Morning check requires the desktop app");
}

// ---------- Bots ----------

export type BotHarness = "claude" | "antigravity";
export type BotPermissionMode = "read_only" | "auto" | "bypass";

export interface BotAssignedAgent {
  kind: "roster" | "bot";
  id: string;
  mode: "handoff" | "delegate";
}

export interface BotSchedule {
  enabled: boolean;
  cron: string;
}

export interface BotConfig {
  id: string;
  name: string;
  description: string;
  specialtyPrompt: string;
  taskPrompt: string;
  harness: BotHarness;
  model: string | null;
  permissionMode: BotPermissionMode;
  cwd: string;
  skills: string[];
  plugins: string[];
  mcps: string[];
  assignedAgent: BotAssignedAgent | null;
  schedule: BotSchedule;
  timeoutSecs: number;
}

export interface BotRun {
  id: string;
  botId: string;
  targetLabel: string | null;
  trigger: "manual" | "cron" | "handoff";
  harness: BotHarness;
  status: "running" | "succeeded" | "failed" | "stopped";
  startedAtMs: number;
  finishedAtMs: number | null;
  output: string;
  error: string | null;
  handoffRunId: string | null;
}

export interface CapabilityItem {
  name: string;
  source: string;
  path: string;
  harness: string;
}

export interface DiscoveredCapabilities {
  skills: CapabilityItem[];
  plugins: CapabilityItem[];
  mcps: CapabilityItem[];
}

export async function botsList(): Promise<BotConfig[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<BotConfig[]>("bots_list");
  }
  return [];
}

export async function botsSave(bot: BotConfig): Promise<BotConfig[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<BotConfig[]>("bots_save", { bot });
  }
  return [bot];
}

export async function botsDelete(id: string): Promise<BotConfig[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<BotConfig[]>("bots_delete", { id });
  }
  return [];
}

export async function botsRuns(): Promise<BotRun[]> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<BotRun[]>("bots_runs");
  }
  return [];
}

export async function botsDiscoverCapabilities(): Promise<DiscoveredCapabilities> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<DiscoveredCapabilities>("bots_discover_capabilities");
  }
  return { skills: [], plugins: [], mcps: [] };
}

export async function botsRunNow(id: string): Promise<BotRun> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<BotRun>("bots_run_now", { id });
  }
  throw new Error("Running bots requires the desktop app");
}

export async function botsStop(id: string): Promise<void> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<void>("bots_stop", { id });
  }
}

export async function botsTerminalCommand(id: string): Promise<string> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<string>("bots_terminal_command", { id });
  }
  throw new Error("Opening a bot in terminal requires the desktop app");
}

/** The last scan of a folder, resolved with the current mapping; null if never scanned. */
export async function serviceMapLoad(root: string): Promise<ServiceMap | null> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<ServiceMap | null>("service_map_load", { root });
  }
  return null;
}

export async function serviceMapScan(root: string): Promise<ServiceMap> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<ServiceMap>("service_map_scan", { root });
  }
  throw new Error("Scanning requires the desktop app");
}

export async function serviceMapMapping(root: string): Promise<MappingFile> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<MappingFile>("service_map_mapping", { root });
  }
  return { mapping: { names: {}, patterns: [], links: [], ignore: [] }, hash: null, error: null };
}

/** Returns the new hash; fails if the file changed on disk since `expectedHash`. */
export async function serviceMapSaveMapping(
  root: string,
  mapping: Mapping,
  expectedHash: string | null,
): Promise<string> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<string>("service_map_save_mapping", { root, mapping, expectedHash });
  }
  throw new Error("Saving the mapping requires the desktop app");
}

export async function serviceMapTestPattern(root: string, rule: PatternRule): Promise<PatternTest> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<PatternTest>("service_map_test_pattern", { root, rule });
  }
  return { count: 0, samples: [] };
}

export async function serviceMapOpen(root: string, project: string, file: string, line: number): Promise<void> {
  if (window.__TAURI_INTERNALS__?.invoke) {
    return window.__TAURI_INTERNALS__.invoke<void>("service_map_open", { root, project, file, line });
  }
}
