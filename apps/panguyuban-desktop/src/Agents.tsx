import React, { useEffect, useRef, useState } from "react";
import {
  AgentSession,
  AgentStatus,
  agentSessions,
  agentUsage,
  killAgent,
  openAgentFolder,
  Quota,
  QuotaGroup,
  QuotaWindow,
  revealAgent,
  TokenWindow,
  UsageReport,
} from "./api";
import { FilterTabs, Icon } from "./ui";
import antigravityLogo from "./assets/antigravity-logo.svg";
import geminiLogo from "./assets/gemini-logo.svg";
import { isReviewInFlight, useReviewInFlight } from "./Builder";
import { ROLE_LABEL, reviewSummary, type TeamReview } from "./team_review";
import { RosterDetail, RosterList, useRoster } from "./Roster";
import { TeamFlow } from "./TeamFlow";

export type TeamEntry = { projectId: string; name: string; agentLabel: string; review: TeamReview };
const TEAM_ROLES = ["engineer", "ux", "qa", "contrarian", "leader"] as const;

const SESSION_POLL_MS = 3_000;
const USAGE_POLL_MS = 45_000;

/** Live agent sessions (polled while the window is visible) and usage (polled while shown). */
export function useAgents(active: boolean, enabled = true) {
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [usage, setUsage] = useState<UsageReport[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // Lives here so the sidebar can open a session in the Agents view.
  const [selectedId, setSelectedId] = useState("");
  const [presets, setPresets] = useState<Record<Harness, string>>(() => {
    try {
      return { ...DEFAULT_PRESET, ...JSON.parse(localStorage.getItem(PRESET_KEY) ?? "{}") };
    } catch {
      return DEFAULT_PRESET;
    }
  });
  const usageAt = useRef(0);

  function setPreset(harness: Harness, name: string) {
    setPresets((prev) => {
      const next = { ...prev, [harness]: name };
      try {
        localStorage.setItem(PRESET_KEY, JSON.stringify(next));
      } catch {
        // storage unavailable: preset resets next launch
      }
      return next;
    });
  }

  async function loadSessions() {
    try {
      setSessions(await agentSessions());
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  }

  async function loadUsage() {
    usageAt.current = Date.now();
    try {
      setUsage(await agentUsage());
    } catch (err) {
      setError(String(err));
    }
  }

  useEffect(() => {
    if (!enabled) {
      setSessions([]);
      return;
    }
    void loadSessions();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void loadSessions();
    }, SESSION_POLL_MS);
    return () => clearInterval(timer);
  }, [enabled]);

  useEffect(() => {
    if (!active || !enabled) return;
    if (Date.now() - usageAt.current > 15_000) void loadUsage();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void loadUsage();
    }, USAGE_POLL_MS);
    return () => clearInterval(timer);
  }, [active, enabled]);

  async function refresh() {
    setRefreshing(true);
    await Promise.all([loadSessions(), loadUsage()]);
    setRefreshing(false);
  }

  const waiting = sessions.filter((s) => s.status === "waiting").length;
  const busy = sessions.filter((s) => s.status === "busy").length;
  return { sessions, usage, presets, setPreset, error, refreshing, refresh, waiting, busy, selectedId, setSelectedId };
}

type AgentsState = ReturnType<typeof useAgents>;
type StatusFilter = "all" | AgentStatus;
type Harness = "claude" | "antigravity";

export const STATUS: Record<AgentStatus, { glyph: string; label: string; rank: number }> = {
  waiting: { glyph: "◆", label: "Needs you", rank: 0 },
  busy: { glyph: "●", label: "Working", rank: 1 },
  idle: { glyph: "○", label: "Idle", rank: 2 },
};

/** top-bar's plan presets: effective tokens per 5h window and per week. */
const PRESETS: Record<Harness, { name: string; fiveHour: number; week: number }[]> = {
  claude: [
    { name: "Pro", fiveHour: 2.5e6, week: 18e6 },
    { name: "Max 5x", fiveHour: 12.5e6, week: 90e6 },
    { name: "Max 20x", fiveHour: 50e6, week: 360e6 },
    { name: "Team / API", fiveHour: 100e6, week: 500e6 },
  ],
  antigravity: [
    { name: "Standard", fiveHour: 3e6, week: 20e6 },
    { name: "Pro", fiveHour: 8e6, week: 50e6 },
    { name: "Heavy", fiveHour: 20e6, week: 120e6 },
    { name: "Max", fiveHour: 50e6, week: 300e6 },
  ],
};
const DEFAULT_PRESET: Record<Harness, string> = { claude: "Max 5x", antigravity: "Pro" };
const PRESET_KEY = "panguyuban.agentPresets";

/** The list pane and detail pane of the Agents section (rendered inside main-stage). */
export function AgentsView(props: {
  agents: AgentsState;
  splitter: React.ReactNode;
  focusButton: React.ReactNode;
  refreshButton?: React.ReactNode;
  /** Opens a handoff of this folder; absent when the Memory feature is off. */
  onHandOff?: (cwd: string, name: string) => void;
  teams: TeamEntry[];
  /** Prototypes whose PRD a team can review; empty when Prototypes is off. */
  reviewable: { id: string; name: string }[];
  onStartTeam: (projectId: string) => void;
  onOpenTeam: (projectId: string) => void;
}) {
  useReviewInFlight();
  const { sessions, usage, error, selectedId, setSelectedId } = props.agents;
  const roster = useRoster();
  const [rosterId, setRosterId] = useState("");
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [tab, setTab] = useState<"sessions" | "teams" | "roster">(
    selectedId.startsWith("team:") ? "teams" : "sessions"
  );
  // In a narrow panel the list and the detail take turns (see DrillBack).
  const [open, setOpen] = useState(Boolean(selectedId));
  const now = useNow(5_000);
  const announcement = useWaitingAnnouncement(sessions);

  // Opening a session or team from elsewhere (the sidebar, a start) shows its tab.
  useEffect(() => {
    if (!selectedId) return;
    setTab(selectedId.startsWith("team:") ? "teams" : "sessions");
    setOpen(true);
  }, [selectedId]);

  useEffect(() => {
    if (!rosterId && roster.agents[0]) setRosterId(roster.agents[0].id);
  }, [rosterId, roster.agents]);

  const sorted = [...sessions].sort(
    (a, b) => STATUS[a.status].rank - STATUS[b.status].rank || b.started_ms - a.started_ms
  );
  const visible = sorted.filter((s) => filter === "all" || s.status === filter);
  const active = visible.find((s) => s.session_id === selectedId) ?? visible[0];
  const groups = (["waiting", "busy", "idle"] as const)
    .map((status) => ({ status, items: visible.filter((s) => s.status === status) }))
    .filter((g) => g.items.length > 0);
  const count = (st: AgentStatus) => sessions.filter((s) => s.status === st).length;

  // Running reviews first, then newest. A stored "running" review may be stale, so in-flight decides.
  const teamSort = (t: TeamEntry) => (isReviewInFlight(t.projectId) ? 0 : 1);
  const teams = [...props.teams].sort(
    (a, b) => teamSort(a) - teamSort(b) || b.review.startedAt - a.review.startedAt
  );
  const shownTeam = teams.find((t) => "team:" + t.projectId === selectedId) ?? teams[0];

  function startTeam(projectId: string) {
    props.onStartTeam(projectId);
    setSelectedId("team:" + projectId);
  }

  return (
    <>
      <section id="agent-list" className="pane pane--list" aria-label="Agents">
        {props.splitter}
        <div className="visually-hidden" role="status">
          {announcement}
        </div>
        <div className="pane-header">
          <h1>Agents</h1>
          <div className="pane-tools">
            <span className="measured">{sessions.length + teams.length}</span>
            {props.refreshButton}
          </div>
        </div>

        <div className="req-subtabs agents-tabs" role="tablist" aria-label="Agents view">
          {(["sessions", "teams", "roster"] as const).map((key) => (
            <button
              key={key}
              type="button"
              role="tab"
              className="req-subtab"
              aria-selected={tab === key}
              onClick={() => setTab(key)}
            >
              {key === "sessions" ? "Sessions" : key === "teams" ? "Teams" : "Roster"}
              <span className="req-subtab-count">
                {key === "sessions" ? sessions.length : key === "teams" ? teams.length : roster.agents.length}
              </span>
            </button>
          ))}
        </div>

        {tab === "roster" ? (
          <RosterList
            roster={roster}
            selectedId={rosterId}
            onSelect={(id) => {
              setRosterId(id);
              setOpen(true);
            }}
          />
        ) : tab === "sessions" ? (
          <>
            <FilterTabs
              label="Agent status filter"
              value={filter}
              onChange={setFilter}
              options={[
                { value: "all", label: "All", count: sessions.length },
                { value: "waiting", label: "Needs you", count: count("waiting") },
                { value: "busy", label: "Working", count: count("busy") },
                { value: "idle", label: "Idle", count: count("idle") },
              ]}
            />

            {error && <p className="agent-error">Could not read agents: {error}</p>}

            {visible.length === 0 ? (
              <p className="agent-empty">
                {sessions.length === 0
                  ? "No agent sessions running. Start claude or Antigravity in a terminal and it shows up here."
                  : "No sessions match this filter."}
              </p>
            ) : (
              groups.map((group) => (
                <section key={group.status} className="ticket-group" aria-label={`${STATUS[group.status].label} sessions`}>
                  <div className="ticket-group-head">
                    <h2>{STATUS[group.status].label}</h2>
                    <span className="measured">{group.items.length}</span>
                  </div>
                  <ul className="ticket-rows">
                    {group.items.map((s) => {
                      const selected = s.session_id === active?.session_id;
                      const running = s.subagents.filter((a) => !a.finished).length;
                      return (
                        <li key={s.session_id}>
                          <button
                            type="button"
                            className="ticket-row"
                            data-selected={selected ? "true" : "false"}
                            aria-current={selected ? "true" : undefined}
                            onClick={() => {
                              setSelectedId(s.session_id);
                              setOpen(true);
                            }}
                          >
                            <span className="ticket-row-top">
                              <span className="agents-name">{s.name}</span>
                              <span className="agents-since" data-status={s.status}>
                                {duration(now - s.status_since_ms)}
                              </span>
                            </span>
                            <span className="agents-meta">
                              <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                                <HarnessIcon harness={s.harness} size={12} />
                                {s.harness === "claude" ? "Claude" : "Antigravity"}
                              </span>
                              {shortModel(s.model) && (
                                <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                                  {s.model?.toLowerCase().includes("gemini") && <HarnessIcon harness="gemini" size={12} />}
                                  {shortModel(s.model)}
                                </span>
                              )}
                              <span className="agents-meta-path">{shortPath(s.cwd)}</span>
                            </span>
                            {running > 0 && (
                              <span className="agents-running">
                                {running} {running === 1 ? "subagent" : "subagents"} running
                              </span>
                            )}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))
            )}

            <UsageMeters
              usage={usage}
              sessions={sessions}
              presets={props.agents.presets}
              onPresetChange={props.agents.setPreset}
              now={now}
            />
          </>
        ) : (
          <>
            <StartTeam reviewable={props.reviewable} onStart={startTeam} />
            {teams.length === 0 ? (
              <p className="agent-empty">
                No team reviews yet. Five agents read a prototype’s PRD: an Engineer, UX and QA at the same
                time, then a Contrarian who pushes back, then a Leader who gives one verdict.
              </p>
            ) : (
              <ul className="ticket-rows">
                {teams.map((t) => {
                  const selected = t.projectId === shownTeam?.projectId;
                  const inFlight = isReviewInFlight(t.projectId);
                  return (
                    <li key={t.projectId}>
                      <button
                        type="button"
                        className="ticket-row"
                        data-selected={selected ? "true" : "false"}
                        aria-current={selected ? "true" : undefined}
                        onClick={() => {
                          setSelectedId("team:" + t.projectId);
                          setOpen(true);
                        }}
                      >
                        <span className="ticket-row-top">
                          <span className="agents-name">{t.name}</span>
                          <span className="agents-since" data-status={inFlight ? "busy" : "idle"}>
                            {duration(now - (inFlight ? t.review.startedAt : t.review.finishedAt ?? t.review.startedAt))}
                          </span>
                        </span>
                        <span className="agents-meta">
                          <span className="agents-meta-path">
                            PRD review, {t.agentLabel}, {reviewSummary(t.review)}
                          </span>
                        </span>
                        <span className="agents-strip" aria-hidden="true">
                          {TEAM_ROLES.map((r) => (
                            <span key={r} className={`is-${t.review.nodes[r].status}`} title={ROLE_LABEL[r]} />
                          ))}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </section>

      <section
        className="pane pane--detail ticket-detail"
        data-drill={open ? "open" : "closed"}
        aria-label={
          tab === "roster"
            ? "Selected specialist"
            : tab === "teams"
              ? "Selected team review"
              : "Selected agent session"
        }
      >
        <DrillBack open={open} label={tab === "roster" ? "Roster" : tab === "teams" ? "Teams" : "Sessions"} onBack={() => setOpen(false)} />
        {tab === "roster" ? (
          <RosterDetail
            roster={roster}
            selectedId={rosterId}
            onSelect={setRosterId}
            focusButton={props.focusButton}
          />
        ) : tab === "teams" ? (
          shownTeam ? (
            <>
              <div className="pane-header">
                <h2>{shownTeam.name}</h2>
                <div className="pane-tools">{props.focusButton}</div>
              </div>
              <p className="agents-meta">
                PRD review, {shownTeam.agentLabel}, started {duration(now - shownTeam.review.startedAt)} ago
              </p>
              <div className="action-group">
                <button type="button" className="btn" onClick={() => props.onOpenTeam(shownTeam.projectId)}>
                  Open in Prototypes
                </button>
                {props.reviewable.some((r) => r.id === shownTeam.projectId) && (
                  <button
                    type="button"
                    className="btn"
                    disabled={isReviewInFlight(shownTeam.projectId)}
                    onClick={() => startTeam(shownTeam.projectId)}
                  >
                    Run again
                  </button>
                )}
              </div>
              <TeamFlow
                key={shownTeam.review.startedAt}
                review={shownTeam.review}
                now={now}
                running={isReviewInFlight(shownTeam.projectId)}
              />
            </>
          ) : (
            <div className="pane-header">
              <h2>No team review yet</h2>
              <div className="pane-tools">{props.focusButton}</div>
            </div>
          )
        ) : active ? (
          <AgentDetail key={active.session_id} session={active} now={now} focusButton={props.focusButton} onEnded={props.agents.refresh} onHandOff={props.onHandOff} />
        ) : (
          <div className="pane-header">
            <h2>No session selected</h2>
            <div className="pane-tools">{props.focusButton}</div>
          </div>
        )}
      </section>
    </>
  );
}

/**
 * The back row of a list + detail hub in a narrow panel, where the detail replaces the list.
 * Hidden by CSS when both fit side by side. Put `data-drill="open|closed"` on the detail pane.
 */
export function DrillBack({ open, label, onBack }: { open: boolean; label: string; onBack: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  // Opening moves focus here (the clicked row just disappeared); a no-op while the button is hidden.
  useEffect(() => {
    if (mounted.current && open) ref.current?.focus({ preventScroll: true });
    mounted.current = true;
  }, [open]);
  return (
    <button
      ref={ref}
      type="button"
      className="drill-back"
      onClick={() => {
        const stage = ref.current?.closest(".main-stage");
        onBack();
        requestAnimationFrame(() =>
          stage?.querySelector<HTMLElement>('.pane--list [aria-current="true"]')?.focus({ preventScroll: true })
        );
      }}
    >
      <span aria-hidden="true">‹</span> {label}
    </button>
  );
}

/** Picks a prototype and starts a team review of its PRD. */
function StartTeam({
  reviewable,
  onStart,
}: {
  reviewable: { id: string; name: string }[];
  onStart: (projectId: string) => void;
}) {
  const [picked, setPicked] = useState("");
  const id = reviewable.some((r) => r.id === picked) ? picked : (reviewable[0]?.id ?? "");
  if (reviewable.length === 0) {
    return (
      <p className="field-help agents-start">
        A team review needs a prototype whose PRD an agent wrote. Create one in Prototypes.
      </p>
    );
  }
  const running = isReviewInFlight(id);
  return (
    <form
      className="agents-start"
      onSubmit={(e) => {
        e.preventDefault();
        if (id && !running) onStart(id);
      }}
    >
      <label htmlFor="team-start-pick" className="visually-hidden">
        Prototype to review
      </label>
      <select id="team-start-pick" value={id} onChange={(e) => setPicked(e.target.value)}>
        {reviewable.map((r) => (
          <option key={r.id} value={r.id}>
            {r.name}
          </option>
        ))}
      </select>
      <button type="submit" className="btn btn--primary" disabled={!id || running}>
        {running ? "Reviewing…" : "Start team review"}
      </button>
    </form>
  );
}

/** Sidebar "Agents" section: sessions grouped by status; click opens one in the Agents view. */
export function SidebarAgents({
  agents,
  onOpen,
  hidden,
  onToggle,
}: {
  agents: AgentsState;
  onOpen: (sessionId: string) => void;
  hidden: boolean;
  onToggle: () => void;
}) {
  const now = useNow(5_000);
  const groups = (["waiting", "busy", "idle"] as const)
    .map((status) => ({
      status,
      sessions: agents.sessions.filter((s) => s.status === status).sort((a, b) => b.started_ms - a.started_ms),
    }))
    .filter((g) => g.sessions.length > 0);

  return (
    <nav className="nav-card sidebar-agents" data-hidden={hidden || undefined} aria-label="Agents">
      <div className="sidebar-agents-head">
        <button type="button" className="sidebar-title sidebar-toggle" aria-expanded={!hidden} onClick={onToggle}>
          <span aria-hidden="true">{hidden ? "▸" : "▾"}</span> Agents
        </button>
        <button
          type="button"
          className="refresh-btn"
          aria-label="Refresh agents"
          title="Refresh agents"
          disabled={agents.refreshing}
          data-spinning={agents.refreshing || undefined}
          onClick={agents.refresh}
        >
          <Icon name="refresh" size={14} />
        </button>
      </div>
      {!hidden && groups.length === 0 && <p className="nav-hint sidebar-agents-empty">No agents running</p>}
      {!hidden && groups.map((g) => (
        <div key={g.status} className="sidebar-agents-group" data-status={g.status}>
          <span className="sidebar-agents-label">
            {STATUS[g.status].label} <span className="measured">{g.sessions.length}</span>
          </span>
          {g.sessions.map((s) => (
            <div key={s.session_id} className="nav-item sidebar-agent" data-status={s.status}>
              <button type="button" className="nav-item-main" title={s.cwd} onClick={() => onOpen(s.session_id)}>
                <span className="nav-glyph">
                  <Icon name="agents" />
                </span>
                <span className="nav-label">{s.name}</span>
                <span className="measured">{duration(now - s.status_since_ms)}</span>
                <span className="status-glyph" aria-hidden="true">
                  {STATUS[s.status].glyph}
                </span>
              </button>
            </div>
          ))}
        </div>
      ))}
    </nav>
  );
}

function AgentDetail({
  session: s,
  now,
  focusButton,
  onEnded,
  onHandOff,
}: {
  session: AgentSession;
  now: number;
  focusButton: React.ReactNode;
  onEnded: () => void;
  onHandOff?: (cwd: string, name: string) => void;
}) {
  const [note, setNote] = useState("");
  // Ending a session cannot be undone, so it takes a second click.
  const [confirmEnd, setConfirmEnd] = useState(false);
  const resume = `cd ${quote(s.cwd)} && claude --resume ${s.session_id}`;

  async function run(label: string, action: () => Promise<void>) {
    try {
      await action();
      setNote(label);
    } catch (err) {
      setNote(String(err));
    }
  }

  return (
    <>
      <div className="agents-band" data-status={s.status}>
        <p className="agents-band-status">
          <span className="agents-band-label">{STATUS[s.status].label}</span>
          <span className="agents-band-for">for {duration(now - s.status_since_ms)}</span>
        </p>
        <div className="agents-band-actions">
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => run("Opened terminal", () => revealAgent(s.pid, s.cwd))}
          >
            Jump to terminal
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => run("Opened folder", () => openAgentFolder(s.cwd))}
          >
            Open folder
          </button>
          {onHandOff && (
            <button type="button" className="btn" onClick={() => onHandOff(s.cwd, s.name)}>
              Hand off
            </button>
          )}
          {s.harness === "claude" && (
            <button
              type="button"
              className="btn"
              onClick={() => run("Copied resume command", () => navigator.clipboard.writeText(resume))}
            >
              Copy resume command
            </button>
          )}
          {confirmEnd ? (
            <>
              <button
                type="button"
                className="btn btn--danger"
                onClick={() => {
                  setConfirmEnd(false);
                  run("Session ended", () => killAgent(s.pid).then(onEnded));
                }}
              >
                Confirm: end {s.name}
              </button>
              <button type="button" className="btn" onClick={() => setConfirmEnd(false)}>
                Cancel
              </button>
            </>
          ) : (
            <button type="button" className="btn" onClick={() => setConfirmEnd(true)}>
              End session
            </button>
          )}
        </div>
      </div>
      <span className="measured" role="status">
        {note}
      </span>

      <div className="ticket-head">
        <span className="measured-ink">{shortPath(s.cwd)}</span>
        <div className="pane-tools">{focusButton}</div>
      </div>
      <h2 className="ticket-title">{s.name}</h2>

      <dl className="agents-facts" aria-label="Session facts">
        <div>
          <dt>Harness</dt>
          <dd>{s.harness === "claude" ? "Claude Code" : "Antigravity"}</dd>
        </div>
        <div>
          <dt>Model</dt>
          <dd>{shortModel(s.model) || "Unknown"}</dd>
        </div>
        <div>
          <dt>Running for</dt>
          <dd>{duration(now - s.started_ms)}</dd>
        </div>
        <div>
          <dt>Tokens in</dt>
          <dd>{compact(s.input_tokens)}</dd>
        </div>
        <div>
          <dt>Tokens out</dt>
          <dd>{compact(s.output_tokens)}</dd>
        </div>
        <div>
          <dt>Session id</dt>
          <dd className="agents-mono">{s.session_id}</dd>
        </div>
        <div className="agents-facts-wide">
          <dt>Folder</dt>
          <dd className="agents-mono">{s.cwd}</dd>
        </div>
      </dl>

      <section className="agents-subs" aria-label="Subagents">
        <h3>Subagents</h3>
        {s.subagents.length === 0 ? (
          <p className="agent-empty">No subagents running or finished in the last 5 minutes.</p>
        ) : (
          <ul>
            {s.subagents.map((a) => (
              <li key={a.id} data-finished={a.finished || undefined}>
                <span className="agents-sub-state">{a.finished ? "Done" : "Running"}</span>
                <span className="agents-sub-desc" title={`${a.agent_type}: ${a.description}`}>
                  {a.description}
                </span>
                <span className="agents-sub-type">{a.agent_type}</span>
                <span className="measured">{duration((a.finished ? a.last_active_ms : now) - a.started_ms)}</span>
                <span className="measured">
                  in {compact(a.input_tokens)}, out {compact(a.output_tokens)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

/** 5h and weekly meters against a plan preset (top-bar's limits card). */
function UsageMeters({
  usage,
  sessions,
  presets,
  onPresetChange,
  now,
}: {
  usage: UsageReport[];
  sessions: AgentSession[];
  presets: Record<Harness, string>;
  onPresetChange: (harness: Harness, name: string) => void;
  now: number;
}) {
  const [harness, setHarness] = useState<Harness>("claude");
  const [groupName, setGroupName] = useState("");
  const report = usage.find((u) => u.harness === harness);
  const preset = presetFor(harness, presets);
  const groups = report?.quota?.groups ?? [];
  const activeGroup = groups.find((g) => g.name === groupName) ?? groups[0] ?? null;
  const fiveQuota = activeGroup ? activeGroup.five_hour : (report?.quota?.five_hour ?? null);
  const weekQuota = activeGroup ? activeGroup.week : (report?.quota?.week ?? null);

  return (
    <div className="usage-card" aria-label="Agent usage limits">
      <div className="usage-head">
        <FilterTabs
          label="Usage harness"
          value={harness}
          onChange={setHarness}
          options={[
            { value: "claude", label: "Claude", count: sessions.filter((x) => x.harness === "claude").length },
            { value: "antigravity", label: "Antigravity", count: sessions.filter((x) => x.harness === "antigravity").length },
          ]}
        />
        {groups.length > 1 && activeGroup ? (
          <label className="usage-preset" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
            <HarnessIcon
              harness={activeGroup.name.toLowerCase().includes("gemini") ? "gemini" : "claude"}
              size={13}
            />
            <span className="visually-hidden">Model group</span>
            <select value={activeGroup.name} onChange={(e) => setGroupName(e.target.value)}>
              {groups.map((g) => (
                <option key={g.name} value={g.name}>
                  {g.name}
                </option>
              ))}
            </select>
          </label>
        ) : !report?.quota ? (
          <label className="usage-preset">
            <span className="visually-hidden">Plan</span>
            <select value={preset.name} onChange={(e) => onPresetChange(harness, e.target.value)}>
              {PRESETS[harness].map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <span className="footer-reset">/usage</span>
        )}
      </div>
      {report ? (
        <>
          <Meter
            label="5-hour window"
            window={report.five_hour}
            quota={fiveQuota}
            limit={preset.fiveHour}
            resetAfterMs={FIVE_HOUR_MS}
            now={now}
          />
          <Meter
            label="Week"
            window={report.week}
            quota={weekQuota}
            limit={preset.week}
            resetAfterMs={WEEK_MS}
            now={now}
          />
          <dl className="usage-today">
            <div>
              <dt>Today</dt>
              <dd>{compact(report.today.effective)}</dd>
            </div>
            <div>
              <dt>In</dt>
              <dd>{compact(report.today.input + report.today.cache_write)}</dd>
            </div>
            <div>
              <dt>Out</dt>
              <dd>{compact(report.today.output)}</dd>
            </div>
            <div>
              <dt>Cache read</dt>
              <dd>{compact(report.today.cache_read)}</dd>
            </div>
          </dl>
        </>
      ) : (
        <p className="agent-empty">Loading usage…</p>
      )}
    </div>
  );
}

const FIVE_HOUR_MS = 5 * 3600e3;
const WEEK_MS = 7 * 24 * 3600e3;

/** The quota to headline: the harness-wide one, else its most-used model group (Antigravity reports per group). */
function headlineQuota(quota: Quota | null): { five: QuotaWindow | null; week: QuotaWindow | null } {
  if (!quota) return { five: null, week: null };
  const most = (pick: (g: QuotaGroup) => QuotaWindow | null) =>
    quota.groups.map(pick).reduce<QuotaWindow | null>((a, b) => (b && (!a || b.used_pct > a.used_pct) ? b : a), null);
  return { five: quota.five_hour ?? most((g) => g.five_hour), week: quota.week ?? most((g) => g.week) };
}

function presetFor(harness: Harness, presets: Record<Harness, string>) {
  return PRESETS[harness].find((p) => p.name === presets[harness]) ?? PRESETS[harness][0];
}

function meterMetrics(
  window: TokenWindow,
  limit: number,
  resetAfterMs: number,
  now: number,
  quota?: QuotaWindow | null
) {
  const pct = quota
    ? Math.min(100, Math.max(0, Math.round(quota.used_pct)))
    : Math.min(100, Math.round((window.effective / limit) * 100));
  const level = pct >= 90 ? "high" : pct >= 70 ? "mid" : "low";
  const resetIn = quota
    ? quota.resets_at_ms !== null
      ? quota.resets_at_ms - now
      : null
    : window.oldest_ms
      ? window.oldest_ms + resetAfterMs - now
      : null;
  return { pct, level, resetIn };
}

export function HarnessIcon({ harness, size = 14 }: { harness: Harness | "gemini"; size?: number }) {
  if (harness === "claude") {
    return (
      <svg className="footer-harness-icon footer-harness-icon--claude" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
        <path d="M8 2v12 M2 8h12 M3.8 3.8l8.4 8.4 M12.2 3.8l-8.4 8.4" />
      </svg>
    );
  }
  const src = harness === "gemini" ? geminiLogo : antigravityLogo;
  return (
    <img
      src={src}
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      className="footer-harness-icon footer-harness-icon--agy"
    />
  );
}

/** The workbench status bar: workspace items (`lead`) on the left, agent limit meters on the right. */
export function AgentFooter(props: {
  agents: AgentsState;
  showLimits: boolean;
  lead?: React.ReactNode;
  onOpenAgents: () => void;
}) {
  const now = useNow(30_000);
  return (
    <footer className="app-footer" aria-label="Status bar">
      <div className="statusbar-lead">{props.lead}</div>
      {props.showLimits && (
        <div className="footer-limits">
          {props.agents.usage.map((report) => {
            const preset = presetFor(report.harness, props.agents.presets);
            const q = headlineQuota(report.quota);
            const five = meterMetrics(report.five_hour, preset.fiveHour, FIVE_HOUR_MS, now, q.five);
            const week = meterMetrics(report.week, preset.week, WEEK_MS, now, q.week);
            const label = report.harness === "claude" ? "Claude" : "Antigravity";
            const source = report.quota ? "/usage" : preset.name;
            const fiveReset = five.resetIn !== null && five.resetIn > 0 ? ` ${duration(five.resetIn)}` : "";
            const weekReset = week.resetIn !== null && week.resetIn > 0 ? ` ${duration(week.resetIn)}` : "";
            return (
              <button
                key={report.harness}
                type="button"
                className="footer-limit"
                title={`${label} (${source}) — 5h: ${five.pct}%${fiveReset}, Week: ${week.pct}%${weekReset}`}
                onClick={props.onOpenAgents}
              >
                <HarnessIcon harness={report.harness} />
                <span
                  className="footer-bar"
                  role="meter"
                  aria-label={`${label} 5-hour usage`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={five.pct}
                >
                  <span
                    className="footer-bar-fill"
                    data-level={five.level}
                    style={{ transform: `scaleX(${five.pct / 100})` }}
                  />
                </span>
                <span className="footer-stat">
                  <span className="footer-reset">5h </span>{five.pct}%{fiveReset && <span className="footer-reset">{fiveReset}</span>}
                </span>
                <span className="footer-sep" aria-hidden="true">·</span>
                <span className="footer-stat">
                  <span className="footer-reset">wk </span>{week.pct}%{weekReset && <span className="footer-reset">{weekReset}</span>}
                </span>
              </button>
            );
          })}
          <button
            type="button"
            className="footer-icon-btn"
            aria-label="Refresh agent limits"
            title="Refresh agent limits"
            disabled={props.agents.refreshing}
            onClick={() => void props.agents.refresh()}
          >
            <Icon name="refresh" size={13} />
          </button>
        </div>
      )}
    </footer>
  );
}

/** Claude and Antigravity limits at a glance, pinned at the foot of the workbench explorer. */
export function LimitsPanel({ agents }: { agents: AgentsState }) {
  const now = useNow(30_000);
  if (!agents.usage.length) return null;
  return (
    <section className="limits-panel" aria-label="Agent limits">
      {agents.usage.map((report) => {
        const preset = presetFor(report.harness, agents.presets);
        const label = report.harness === "claude" ? "Claude" : "Antigravity";
        const groups = report.quota?.groups ?? [];
        // One row per model group when the harness reports several (Antigravity), else the harness itself.
        const rows = groups.length > 1
          ? groups.map((g) => ({ name: g.name, five: g.five_hour, week: g.week }))
          : [{ name: "", ...headlineQuota(report.quota) }];
        return (
          <div key={report.harness} className="limits-harness">
            <h3 className="limits-title">
              <HarnessIcon harness={report.harness} size={13} />
              {label}
              <span className="limits-source">{report.quota ? "/usage" : preset.name}</span>
            </h3>
            {rows.map((row) => (
              <div key={row.name} className="limits-group">
                {row.name && <div className="limits-group-name">{row.name}</div>}
                <Meter label="5 hours" window={report.five_hour} quota={row.five} limit={preset.fiveHour} resetAfterMs={FIVE_HOUR_MS} now={now} />
                <Meter label="Week" window={report.week} quota={row.week} limit={preset.week} resetAfterMs={WEEK_MS} now={now} />
              </div>
            ))}
          </div>
        );
      })}
    </section>
  );
}

function Meter(props: {
  label: string;
  window: TokenWindow;
  quota?: QuotaWindow | null;
  limit: number;
  resetAfterMs: number;
  now: number;
}) {
  const { pct, level, resetIn } = meterMetrics(props.window, props.limit, props.resetAfterMs, props.now, props.quota);
  const valueText = props.quota
    ? `${pct}% used`
    : `${pct}% used, ${compact(props.window.effective)} of ${compact(props.limit)}`;
  return (
    <div className="meter">
      <div className="meter-label">
        <span>{props.label}</span>
        {resetIn !== null && resetIn > 0 && <span className="meter-reset">resets in {duration(resetIn)}</span>}
        <span className="measured">{pct}%</span>
      </div>
      <div
        className="meter-track"
        role="meter"
        aria-label={`${props.label} usage`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        aria-valuetext={valueText}
      >
        <span className="meter-fill" data-level={level} style={{ transform: `scaleX(${pct / 100})` }} />
      </div>
    </div>
  );
}

/** Text for the hidden live region: only "now waiting for you" transitions, never ticking numbers. */
function useWaitingAnnouncement(sessions: AgentSession[]): string {
  const previous = useRef<Map<string, AgentStatus>>(new Map());
  const [message, setMessage] = useState("");
  useEffect(() => {
    const newlyWaiting = sessions.filter(
      (s) => s.status === "waiting" && previous.current.has(s.session_id) && previous.current.get(s.session_id) !== "waiting"
    );
    if (newlyWaiting.length) setMessage(newlyWaiting.map((s) => `${s.name} needs you`).join(". "));
    previous.current = new Map(sessions.map((s) => [s.session_id, s.status]));
  }, [sessions]);
  return message;
}

export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

function compact(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(Math.round(n));
}

export function duration(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function shortPath(cwd: string): string {
  return cwd.replace(/^\/Users\/[^/]+/, "~");
}

/** "claude-opus-5-5" -> "opus-5-5". */
export function shortModel(model: string | null): string {
  return model ? model.replace(/^claude-/, "") : "";
}

function quote(path: string): string {
  return /^[\w./~-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;
}
