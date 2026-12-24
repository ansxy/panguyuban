import React, { useEffect, useRef, useState } from "react";
import { AgentSession, CalendarEvent, calendarEvents, folderList, openMeeting, PullRequest, Ticket } from "./api";
import { duration, HarnessIcon, shortModel, shortPath, useNow } from "./Agents";
import { minutesLabel, projectName, todayHeadline } from "./today_logic";
import { type BotsState } from "./Bots";
import { type RuntimeState } from "./Runtime";
import { type Project, stagesFor } from "./builder_flow";
import type { FeatureKey } from "./features";
import {
  addTicketFolder,
  foldersForTicket,
  formatTicketContext,
  parseTicketFolders,
  promoteTicketFolder,
  removeTicketFolder,
  type TicketFolderMap,
} from "./ticket_folders";
import { Icon } from "./ui";
import {
  availableOverviewWidgets,
  defaultOverviewWidgets,
  type OverviewWidgetKey,
  visibleOverviewWidgets,
  type WorkspaceMode,
} from "./workspace_mode";

const DAY_MS = 86_400_000;
const CALENDAR_POLL_MS = 30 * 60_000;

/** Home: today's meetings and calendar beside what needs you across tickets, PRs, prototypes and agents. */
export function OverviewView(props: {
  mode?: WorkspaceMode;
  features: Record<FeatureKey, boolean>;
  widgets?: Record<OverviewWidgetKey, boolean>;
  onToggleWidget?: (key: OverviewWidgetKey, on: boolean) => void;
  calendar: CalendarState;
  myActiveTickets: Ticket[];
  reviewPrs: PullRequest[];
  mergePrs: PullRequest[];
  agents: AgentSession[];
  runtime?: RuntimeState;
  bots?: BotsState;
  prototypes?: Project[];
  /** `~`-relative folders the user works in (spaces, agents, configured repo). */
  knownFolders: string[];
  onOpenInTerminal: (folder: string) => void;
  onOpenTicket: (key: string) => void;
  onOpenPr: (pr: PullRequest, view: "review" | "merge") => void;
  onOpenAgent: (sessionId: string) => void;
  onOpenBot?: (botId?: string) => void;
  onOpenRuntime?: () => void;
  onOpenRuntimeContainer?: (id: string) => void;
  onOpenRuntimePort?: (pid: number) => void;
  onOpenPrototype?: (id: string) => void;
  onNewPrototype?: () => void;
  onOpenSettings?: () => void;
  ticketFolders: TicketFolderMap;
  onSetBaseFolder: (ticketKey: string, folder: string) => void;
  refreshButton?: React.ReactNode;
}) {
  const { myActiveTickets, reviewPrs, mergePrs } = props;
  const mode: WorkspaceMode = props.mode ?? "developer";
  const isDev = mode === "developer";
  const widgets = props.widgets ?? defaultOverviewWidgets(mode);
  const { features } = props;
  const visible = new Set(visibleOverviewWidgets(mode, features, widgets));
  const modeWidgets = availableOverviewWidgets(mode);
  const allFeaturesOff = modeWidgets.every((w) => w.feature != null && !features[w.feature]);

  const [customizeOpen, setCustomizeOpen] = useState(false);
  const customizeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!customizeOpen) return;
    function onPointerDown(e: MouseEvent) {
      if (customizeRef.current && !customizeRef.current.contains(e.target as Node)) {
        setCustomizeOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setCustomizeOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [customizeOpen]);

  const now = useNow(30_000);
  const showMeetings = visible.has("meetings");
  const cal = props.calendar;
  const folders = useProjectFolders(isDev ? props.knownFolders : []);
  // Waiting first: those are the ones blocked on you.
  const liveAgents = props.agents
    .filter((a) => a.status !== "idle")
    .sort((a, b) => Number(b.status === "waiting") - Number(a.status === "waiting"));
  const waitingAgents = liveAgents.filter((a) => a.status === "waiting");
  const busyAgents = liveAgents.filter((a) => a.status === "busy");
  const waiting = waitingAgents.length;
  const showAgents = visible.has("agents");
  const headline = showAgents ? todayHeadline(waiting, busyAgents.length) : null;
  const recentPrototypes = (props.prototypes ?? []).slice(0, 5);
  const anyCard =
    visible.has("bots") ||
    (showAgents && !headline) ||
    visible.has("runtime") ||
    visible.has("reviewPrs") ||
    visible.has("mergePrs") ||
    visible.has("tickets") ||
    visible.has("prototypes");
  const meetingsLeft = (cal.byDay.get(dayKey(new Date(now))) ?? []).filter((e) => !e.all_day && e.end_ms > now).length;

  return (
    <section className="pane overview" aria-label="Overview">
      <div className="pane-header">
        <div>
          <span className="measured">
            {new Date(now).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" })}
          </span>
          <h1 className={headline ? "today-hero" : undefined} data-muted={headline?.muted || undefined}>
            {headline ? headline.text : greeting(now)}
          </h1>
        </div>
        <div className="pane-tools">
          {showMeetings && meetingsLeft > 0 && (
            <span className="lead overview-summary">
              {`${meetingsLeft} meeting${meetingsLeft === 1 ? "" : "s"} left today`}
            </span>
          )}
          {props.onToggleWidget && (
            <div className="overview-customize-wrap" ref={customizeRef}>
              <button
                type="button"
                className="btn"
                aria-expanded={customizeOpen}
                aria-haspopup="true"
                onClick={() => setCustomizeOpen((o) => !o)}
              >
                Customize
              </button>
              {customizeOpen && (
                <div className="overview-customize" role="dialog" aria-label="Customize overview">
                  <div className="overview-customize-head">
                    <span className="field-label">Overview widgets</span>
                  </div>
                  <ul className="overview-customize-list">
                    {modeWidgets.map((w) => {
                      const featureOn = w.feature ? features[w.feature] : true;
                      const checked = featureOn && widgets[w.key] !== false;
                      return (
                        <li key={w.key} className="overview-customize-row">
                          <button
                            type="button"
                            role="switch"
                            className="switch"
                            aria-checked={checked}
                            aria-label={w.label}
                            disabled={!featureOn}
                            onClick={() => props.onToggleWidget?.(w.key, !checked)}
                          />
                          <div className="overview-customize-text">
                            <span>{w.label}</span>
                            {!featureOn && <span className="overview-customize-note">Off in Settings</span>}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
          )}
          {props.refreshButton}
        </div>
      </div>

      {visible.size === 0 ? (
        <div className="overview-empty">
          <h2>Your Overview is clear</h2>
          <p className="lead">
            {allFeaturesOff
              ? "All sections for this mode are turned off in Settings."
              : "Pick which widgets you want to see here."}
          </p>
          <div className="overview-empty-actions">
            {props.onToggleWidget && !allFeaturesOff && (
              <button type="button" className="btn btn--primary" onClick={() => setCustomizeOpen(true)}>
                Customize overview
              </button>
            )}
            {props.onOpenSettings && allFeaturesOff && (
              <button type="button" className="btn btn--primary" onClick={props.onOpenSettings}>
                Open Settings
              </button>
            )}
          </div>
        </div>
      ) : (
      <div className="overview-layout" data-no-rail={!showMeetings || undefined}>
        <div className="overview-main">
          {showAgents && waiting > 0 && (
            <div className="today-queue">
              {waitingAgents.map((a) => (
                <div key={a.session_id} className="today-card">
                  <div className="today-card-text">
                    <strong title={a.cwd}>{projectName(a.cwd)}</strong>
                    <span className="today-meta">
                      {[a.harness, `waiting ${minutesLabel(now - a.status_since_ms)}`, shortModel(a.model)]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </div>
                  <button type="button" className="btn btn--primary" onClick={() => props.onOpenAgent(a.session_id)}>
                    Open session
                  </button>
                </div>
              ))}
            </div>
          )}
          {showAgents && busyAgents.length > 0 && (
            <div className="today-working">
              <h2 className="today-working-title">Working right now</h2>
              <ul>
                {busyAgents.map((a) => (
                  <li key={a.session_id}>
                    <button type="button" onClick={() => props.onOpenAgent(a.session_id)}>
                      <span className="today-dot" aria-hidden="true" />
                      <span className="today-working-name">{projectName(a.cwd)}</span>
                      <span className="today-meta">working {minutesLabel(now - a.status_since_ms).replace("just now", "<1 min")}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {showMeetings && <MeetingNow events={cal.events} error={cal.error} now={now} />}

          {anyCard && (
          <div className="overview-grid">
            {visible.has("bots") && props.bots && (
              <BotsOverviewCard bots={props.bots} onOpenBot={props.onOpenBot} />
            )}
            {/* The Today hero already lists live agents; the card is only the empty state now. */}
            {showAgents && !headline && (
            <Card title="Agents" alert={waiting > 0} empty="No agents working">
              {liveAgents.map((a) => (
                <Row
                  key={a.session_id}
                  id={a.name}
                  chip={a.status === "waiting" ? "Needs you" : undefined}
                  person={a.status === "waiting"}
                  title={a.cwd}
                  onOpen={() => props.onOpenAgent(a.session_id)}
                />
              ))}
            </Card>
            )}
            {visible.has("runtime") && props.runtime && (
            <Card
              title="Runtime"
              empty="No running containers or active ports"
              action={
                props.onOpenRuntime ? (
                  <button type="button" className="btn" onClick={props.onOpenRuntime}>
                    Open Runtime
                  </button>
                ) : undefined
              }
            >
              {[
                ...props.runtime.runningContainers.map((c) => {
                  const busy = Boolean(props.runtime?.busyKeys[`c:${c.id}`]);
                  return (
                    <Row
                      key={`c:${c.id}`}
                      id={c.name}
                      chip={c.ports.length > 0 ? `:${c.ports[0]}` : c.cli}
                      title={c.image}
                      onOpen={() => props.onOpenRuntimeContainer?.(c.id)}
                    >
                      <div className="runtime-row-actions">
                        {c.ports[0] && (
                          <button
                            type="button"
                            className="btn"
                            onClick={() => void props.runtime?.openPort(c.ports[0])}
                          >
                            Open :{c.ports[0]}
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn"
                          disabled={busy}
                          onClick={() => void props.runtime?.actContainer(c, "stop")}
                        >
                          {busy ? "Stopping…" : "Stop"}
                        </button>
                      </div>
                    </Row>
                  );
                }),
                ...props.runtime.ports.map((p) => {
                  const busy = Boolean(props.runtime?.busyKeys[`p:${p.pid}`]);
                  return (
                    <Row
                      key={`p:${p.pid}`}
                      id={`:${p.ports[0]}`}
                      chip={p.name}
                      title={p.cwd ? shortPath(p.cwd) : p.command}
                      onOpen={() => props.onOpenRuntimePort?.(p.pid)}
                    >
                      <div className="runtime-row-actions">
                        <button
                          type="button"
                          className="btn"
                          onClick={() => void props.runtime?.openPort(p.ports[0])}
                        >
                          Open
                        </button>
                        <button
                          type="button"
                          className="btn"
                          disabled={busy}
                          onClick={() => void props.runtime?.killPort(p, false)}
                        >
                          {busy ? "Killing…" : "Kill"}
                        </button>
                      </div>
                    </Row>
                  );
                }),
              ]}
            </Card>
            )}
            {visible.has("reviewPrs") && (
            <Card title="Review requested" empty="No reviews waiting">
              {reviewPrs.map((p) => (
                <PrRow key={`${p.repo}#${p.number}`} pr={p} onOpen={() => props.onOpenPr(p, "review")} />
              ))}
            </Card>
            )}
            {visible.has("prototypes") && (
            <Card
              title="Recent prototypes"
              empty="No prototypes yet"
              action={
                props.onNewPrototype ? (
                  <button type="button" className="btn" onClick={props.onNewPrototype}>
                    New prototype
                  </button>
                ) : undefined
              }
            >
              {recentPrototypes.map((p) => {
                const stageLabel =
                  p.stage === "done"
                    ? "Done"
                    : (stagesFor(p).find((s) => s.key === p.stage)?.label ?? p.stage);
                return (
                  <Row
                    key={p.id}
                    id={stageLabel}
                    title={p.name || "Untitled prototype"}
                    onOpen={() => props.onOpenPrototype?.(p.id)}
                  />
                );
              })}
            </Card>
            )}
            {visible.has("tickets") && (
            <Card title="My tickets in progress" empty="Nothing in progress">
              {myActiveTickets.map((t) => {
                const picked = foldersForTicket(props.ticketFolders, t.key);
                const folder = picked[0] ?? "";
                return (
                  <Row key={t.key} id={t.key} chip={t.state === "InReview" ? "In review" : undefined} title={t.title} onOpen={() => props.onOpenTicket(t.key)}>
                    {isDev && (
                    <div className="ticket-terminal">
                      <FolderPicker
                        id={`project-${t.key}`}
                        label={`Project for ${t.key}`}
                        value={folder}
                        options={[...new Set([folder, ...folders])].filter(Boolean)}
                        onChange={(f) => props.onSetBaseFolder(t.key, f)}
                      />
                      {picked.length > 1 && (
                        <span className="chip chip--instrument" title={`Related: ${picked.slice(1).join(", ")}`}>
                          +{picked.length - 1}
                        </span>
                      )}
                      <button
                        type="button"
                        className="btn"
                        disabled={!folder}
                        onClick={() => {
                          props.onSetBaseFolder(t.key, folder);
                          void navigator.clipboard?.writeText(formatTicketContext(t, picked.length ? picked : [folder])).catch(() => {});
                          props.onOpenInTerminal(folder);
                        }}
                      >
                        Open in terminal
                      </button>
                    </div>
                    )}
                  </Row>
                );
              })}
            </Card>
            )}
            {visible.has("mergePrs") && (
            <Card title="Ready to merge" empty="Nothing approved yet">
              {mergePrs.map((p) => (
                <PrRow key={`${p.repo}#${p.number}`} pr={p} onOpen={() => props.onOpenPr(p, "merge")} />
              ))}
            </Card>
            )}
          </div>
          )}
        </div>

        {showMeetings && (
          <aside className="overview-rail" aria-label="Calendar">
            <MonthCalendar cal={cal} now={now} />
            <Agenda day={cal.selected} events={cal.byDay.get(dayKey(cal.selected)) ?? []} now={now} />
          </aside>
        )}
      </div>
      )}
    </section>
  );
}

/** The shown month's events (plus today's, for the meeting card), synced every 30 minutes. */
export function useCalendar(enabled: boolean) {
  const [month, setMonth] = useState(() => startOfMonth(new Date()));
  const [selected, setSelected] = useState(() => startOfDay(new Date()));
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const days = monthGrid(month);
  const gridFrom = days[0].getTime();
  const gridTo = days[days.length - 1].getTime() + DAY_MS;

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const load = () => {
      const today = startOfDay(new Date()).getTime();
      const from = Math.min(gridFrom, today);
      const to = Math.max(gridTo, today + DAY_MS);
      return calendarEvents(from, to)
        .then((list) => {
          if (!active) return;
          setEvents(list);
          setError(null);
        })
        .catch((err) => {
          if (active) setError(String(err));
        });
    };
    void load();
    const timer = setInterval(() => {
      void load();
    }, CALENDAR_POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [gridFrom, gridTo, enabled, reloadTick]);

  // Day key -> events touching that day; an all-day or overnight event lands on each of its days.
  const byDay = new Map<string, CalendarEvent[]>();
  for (const e of events) {
    for (let d = startOfDay(new Date(e.start_ms)); d.getTime() < Math.max(e.end_ms, e.start_ms + 1); d = addDays(d, 1)) {
      const k = dayKey(d);
      byDay.set(k, [...(byDay.get(k) ?? []), e]);
    }
  }

  function showMonth(next: Date) {
    setMonth(startOfMonth(next));
  }
  function select(day: Date) {
    setSelected(day);
    if (day.getMonth() !== month.getMonth()) showMonth(day);
  }
  function refresh() {
    setReloadTick((t) => t + 1);
  }
  return { month, days, selected, events, byDay, error, showMonth, select, refresh };
}

export type CalendarState = ReturnType<typeof useCalendar>;

/** The meeting on now (with time elapsed and Join), else today's next one. */
function MeetingNow({ events, error, now }: { events: CalendarEvent[]; error: string | null; now: number }) {
  const today = dayKey(new Date(now));
  const timed = events.filter((e) => !e.all_day && dayKey(new Date(e.start_ms)) === today);
  const current = timed.find((e) => e.start_ms <= now && now < e.end_ms);
  const next = timed.find((e) => e.start_ms > now);
  const later = current && timed.find((e) => e.start_ms >= current.end_ms);
  const shown = current ?? next;

  if (error) {
    return (
      <div className="meeting-card" data-state="empty">
        <h2>Meetings</h2>
        <p className="lead">{error}</p>
      </div>
    );
  }
  if (!shown) {
    return (
      <div className="meeting-card" data-state="empty">
        <h2>No more meetings today</h2>
        <p className="lead">The rest of the day is clear for focus work.</p>
      </div>
    );
  }
  return (
    <div className="meeting-card" data-state={current ? "now" : "next"}>
      <div className="meeting-top">
        <span className="meeting-status" role="status">
          {current
            ? `Now, ${duration(current.end_ms - now)} left`
            : `Up next in ${duration(shown.start_ms - now)}`}
        </span>
        {shown.join_url && (
          <button type="button" className="btn btn--primary" onClick={() => void openMeeting(shown.join_url!)}>
            Join
          </button>
        )}
      </div>
      <h2>{shown.title}</h2>
      <span className="measured-ink">
        {timeRange(shown)}
        {shown.location && !shown.location.startsWith("http") ? `, ${shown.location}` : ""}
        {shown.calendar ? ` (${shown.calendar})` : ""}
      </span>
      {current && (
        <progress
          className="meeting-progress"
          aria-label="Meeting time elapsed"
          max={current.end_ms - current.start_ms}
          value={now - current.start_ms}
        />
      )}
      {later && (
        <span className="record-meta">
          Then {later.title} at {clock(later.start_ms)}
        </span>
      )}
    </div>
  );
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function MonthCalendar({ cal, now }: { cal: CalendarState; now: number }) {
  const today = dayKey(new Date(now));
  return (
    <div className="month-cal">
      <div className="month-cal-head">
        <h2>{cal.month.toLocaleDateString(undefined, { month: "long", year: "numeric" })}</h2>
        <div className="pane-tools">
          <button type="button" className="collapse-btn" aria-label="Previous month" onClick={() => cal.showMonth(addMonths(cal.month, -1))}>
            <Icon name="prev" size={14} />
          </button>
          <button type="button" className="btn month-cal-today" onClick={() => cal.select(startOfDay(new Date(now)))}>
            Today
          </button>
          <button type="button" className="collapse-btn" aria-label="Next month" onClick={() => cal.showMonth(addMonths(cal.month, 1))}>
            <Icon name="next" size={14} />
          </button>
        </div>
      </div>
      <div className="month-cal-grid" role="grid">
        {WEEKDAYS.map((w) => (
          <span key={w} className="month-cal-weekday" aria-hidden="true">
            {w[0]}
          </span>
        ))}
        {cal.days.map((d) => {
          const k = dayKey(d);
          const count = cal.byDay.get(k)?.length ?? 0;
          return (
            <button
              key={k}
              type="button"
              className="month-cal-day"
              data-today={k === today || undefined}
              data-selected={k === dayKey(cal.selected) || undefined}
              data-outside={d.getMonth() !== cal.month.getMonth() || undefined}
              aria-label={`${d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" })}, ${count} event${count === 1 ? "" : "s"}`}
              onClick={() => cal.select(d)}
            >
              {d.getDate()}
              <span className="month-cal-dots" aria-hidden="true">
                {Array.from({ length: Math.min(count, 3) }, (_, i) => (
                  <i key={i} />
                ))}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Agenda({ day, events, now }: { day: Date; events: CalendarEvent[]; now: number }) {
  return (
    <div className="agenda">
      <h2>{dayLabel(day.getTime(), now)}</h2>
      {events.length === 0 && <p className="record-meta">No meetings</p>}
      <ol className="agenda-list">
        {events.map((e) => {
          const state = e.end_ms <= now ? "past" : e.start_ms <= now ? "now" : "later";
          return (
            <li key={e.id} className="agenda-item" data-state={e.all_day ? "allday" : state}>
              <span className="agenda-time measured">{e.all_day ? "All day" : clock(e.start_ms)}</span>
              <span className="agenda-body">
                <span className="agenda-title">{e.title}</span>
                {!e.all_day && <span className="agenda-meta">{duration(e.end_ms - e.start_ms)}</span>}
              </span>
              {e.join_url && state !== "past" && (
                <button type="button" className="agenda-join" onClick={() => void openMeeting(e.join_url!)}>
                  Join
                </button>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function Card(props: {
  title: string;
  empty: string;
  alert?: boolean;
  action?: React.ReactNode;
  children: React.ReactNode[];
}) {
  const count = props.children.length;
  if (!count) {
    return (
      <div className="overview-card" data-empty>
        <div className="overview-card-head">
          <h2>{props.title}</h2>
          {props.action}
        </div>
        <span className="overview-card-empty">{props.empty}</span>
      </div>
    );
  }
  return (
    <div className="overview-card">
      <div className="overview-card-head">
        <h2>
          {props.title} <span className="measured overview-count" data-alert={props.alert || undefined}>{count}</span>
        </h2>
        {props.action}
      </div>
      <ul className="record-list">{props.children}</ul>
    </div>
  );
}

function PrRow({ pr, onOpen }: { pr: PullRequest; onOpen: () => void }) {
  const failing = typeof pr.ci_state === "object" && "Failing" in pr.ci_state;
  return (
    <Row
      id={`${pr.repo.split("/").pop()}#${pr.number}`}
      chip={failing ? "CI failing" : undefined}
      bad={failing}
      title={pr.title}
      onOpen={onOpen}
    />
  );
}

function Row(props: {
  id: string;
  /** Only when it adds to the section heading (a failing check, a different state). */
  chip?: string;
  bad?: boolean;
  person?: boolean;
  title: string;
  onOpen: () => void;
  children?: React.ReactNode;
}) {
  const chipClass = props.bad ? "chip chip--bad" : props.person ? "chip chip--person" : "chip";
  return (
    <li className="record-item">
      <div className="record-top">
        <button type="button" className="record-select-btn" onClick={props.onOpen}>
          {props.id}
        </button>
        <span className="record-title" title={props.title}>{props.title}</span>
        {props.chip && <span className={chipClass}>{props.chip}</span>}
      </div>
      {props.children}
    </li>
  );
}

/** Type-to-filter folder picker (ARIA combobox); the matches open in place under the field. */
export function FolderPicker(props: {
  id: string;
  label: string;
  value: string;
  placeholder?: string;
  options: string[];
  onChange: (folder: string) => void;
}) {
  // null while closed; otherwise what's typed so far.
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);
  const name = (f: string) => f.replace(/^~\//, "");
  const matches = props.options.filter((f) => name(f).toLowerCase().includes((query ?? "").toLowerCase()));
  const listId = `${props.id}-list`;

  useEffect(() => {
    listRef.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active]);

  function pick(folder: string | undefined, input: HTMLElement | null) {
    if (folder) props.onChange(folder);
    input?.blur();
  }

  return (
    <div className="folder-picker">
      <input
        id={props.id}
        type="text"
        role="combobox"
        className="input-field"
        aria-label={props.label}
        aria-expanded={query !== null}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={query !== null && matches[active] ? `${listId}-${active}` : undefined}
        autoComplete="off"
        spellCheck={false}
        placeholder={props.placeholder ?? (props.value ? name(props.value) : "Search projects…")}
        value={query ?? (props.value ? name(props.value) : "")}
        onFocus={() => {
          setQuery("");
          setActive(0);
        }}
        onBlur={() => setQuery(null)}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={(e) => {
          const n = matches.length;
          if ((e.key === "ArrowDown" || e.key === "ArrowUp") && n) {
            e.preventDefault();
            setActive((a) => (a + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
          } else if (e.key === "Enter") {
            e.preventDefault();
            pick(matches[active], e.currentTarget);
          } else if (e.key === "Escape") {
            e.currentTarget.blur();
          }
        }}
      />
      {query !== null && (
        <ul id={listId} ref={listRef} role="listbox" aria-label={props.label} className="folder-picker-list">
          {matches.map((f, i) => (
            <li
              key={f}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              data-current={f === props.value || undefined}
              // mousedown, so the pick lands before the field loses focus and closes the list
              onMouseDown={(e) => {
                e.preventDefault();
                pick(f, document.getElementById(props.id));
              }}
              onMouseEnter={() => setActive(i)}
            >
              {name(f)}
            </li>
          ))}
          {matches.length === 0 && <li className="folder-picker-empty">No matching folder</li>}
        </ul>
      )}
    </div>
  );
}

/**
 * Folders to pick a ticket's project from: the known ones plus their siblings
 * (a known ~/project/a also offers everything else in ~/project).
 */
export function useProjectFolders(known: string[]): string[] {
  const [found, setFound] = useState<string[]>([]);
  const ok = known.filter((f) => f.startsWith("~/"));
  const parents = parentFolders(ok);
  useEffect(() => {
    if (!window.__TAURI_INTERNALS__) return;
    void listSubfolders(parents).then(setFound);
  }, [parents.join("\n")]);
  return [...new Set([...ok, ...found])].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

/** The distinct parent folders of `~/` paths, leaving out `~` itself. */
function parentFolders(paths: string[]): string[] {
  return [...new Set(paths.map((f) => f.slice(0, f.lastIndexOf("/"))))].filter((p) => p !== "~");
}

/** The sub-folders (no dot-folders) of each of `parents`. */
async function listSubfolders(parents: string[]): Promise<string[]> {
  const lists = await Promise.all(
    parents.map((p) =>
      folderList(p)
        .then((entries) => entries.filter((e) => e.is_dir && !e.name.startsWith(".")).map((e) => `${p}/${e.name}`))
        .catch(() => [])
    )
  );
  return lists.flat();
}

/** `known` plus the sub-folders of their parents: where sibling projects live. */
export async function withSiblingFolders(known: string[]): Promise<string[]> {
  const ok = known.filter((f) => f.startsWith("~/"));
  return [...new Set([...ok, ...(await listSubfolders(parentFolders(ok)))])];
}

const TICKET_FOLDERS_KEY = "panguyuban.ticketFolders";

/** Ticket key -> ordered project folders picked for it (index 0 = Base Space), remembered on this machine. */
export function useTicketFolders() {
  const [map, setMap] = useState<TicketFolderMap>(() => {
    try {
      return parseTicketFolders(localStorage.getItem(TICKET_FOLDERS_KEY));
    } catch {
      return {};
    }
  });
  function update(f: (prev: TicketFolderMap) => TicketFolderMap) {
    setMap((prev) => {
      const next = f(prev);
      try {
        localStorage.setItem(TICKET_FOLDERS_KEY, JSON.stringify(next));
      } catch {
        // storage unavailable: the pick lasts until the app closes
      }
      return next;
    });
  }
  return {
    map,
    add: (ticketKey: string, folder: string) => update((m) => addTicketFolder(m, ticketKey, folder)),
    remove: (ticketKey: string, folder: string) => update((m) => removeTicketFolder(m, ticketKey, folder)),
    promote: (ticketKey: string, folder: string) => update((m) => promoteTicketFolder(m, ticketKey, folder)),
  };
}

function greeting(now: number): string {
  const h = new Date(now).getHours();
  return h < 11 ? "Good morning" : h < 15 ? "Good afternoon" : "Good evening";
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
const timeRange = (e: CalendarEvent) => (e.all_day ? "All day" : `${clock(e.start_ms)} – ${clock(e.end_ms)}`);

function dayLabel(ms: number, now = Date.now()): string {
  const diff = Math.round((startOfDay(new Date(ms)).getTime() - startOfDay(new Date(now)).getTime()) / DAY_MS);
  if (diff === 0) return "Today";
  if (diff === 1) return "Tomorrow";
  if (diff === -1) return "Yesterday";
  return new Date(ms).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "short" });
}

const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const startOfMonth = (d: Date) => new Date(d.getFullYear(), d.getMonth(), 1);
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const addMonths = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth() + n, 1);

/** Six Monday-first weeks covering `month`. */
function monthGrid(month: Date): Date[] {
  const first = addDays(month, -((month.getDay() + 6) % 7));
  return Array.from({ length: 42 }, (_, i) => addDays(first, i));
}

/** Overview card showing configured bots and their latest run output, replacing the old Node.js check. */
function BotsOverviewCard(props: { bots: BotsState; onOpenBot?: (botId?: string) => void }) {
  const { bots } = props;
  const [expandedId, setExpandedId] = useState<string | null>(null);

  return (
    <Card
      title="Bots"
      alert={bots.runningCount > 0}
      empty="No bots configured yet"
      action={
        props.onOpenBot ? (
          <button type="button" className="btn" onClick={() => props.onOpenBot?.()}>
            Open Bots
          </button>
        ) : undefined
      }
    >
      {bots.bots.map((bot) => {
        const running = bots.runningBotIds.has(bot.id);
        const lastRun = bots.runs.find((r) => r.botId === bot.id) ?? null;
        const expanded = expandedId === bot.id;
        const preview = lastRun?.error
          ? lastRun.error
          : lastRun?.output
            ? lastRun.output.trim().split("\n")[0].slice(0, 140)
            : null;
        return (
          <div key={bot.id} className="overview-bot-item">
            <div className="overview-bot-head">
              <button
                type="button"
                className="overview-bot-title"
                onClick={() => props.onOpenBot?.(bot.id)}
                title={bot.description || bot.name}
              >
                <HarnessIcon harness={bot.harness} size={13} />
                <span>{bot.name || "Untitled bot"}</span>
              </button>
              <span className="bot-pill" data-status={running ? "running" : lastRun?.status ?? "idle"}>
                {running ? "Running" : lastRun ? lastRun.status : "Ready"}
              </span>
              {running ? (
                <button type="button" className="btn btn--danger" onClick={() => void bots.handleStop(bot.id)}>
                  Stop
                </button>
              ) : (
                <button type="button" className="btn" onClick={() => void bots.handleRun(bot.id)}>
                  Run
                </button>
              )}
            </div>
            {lastRun && (
              <div className="overview-bot-result">
                <button
                  type="button"
                  className="overview-bot-preview"
                  onClick={() => setExpandedId(expanded ? null : bot.id)}
                >
                  <span className={lastRun.error ? "bot-error" : "bot-muted"}>
                    {preview || "(no output)"}
                  </span>
                  <span className="measured">{clock(lastRun.startedAtMs)}</span>
                </button>
                {expanded && (
                  <pre className="bot-run-output">
                    {lastRun.error ? `${lastRun.error}\n\n${lastRun.output}` : lastRun.output || "(no output)"}
                  </pre>
                )}
              </div>
            )}
          </div>
        );
      })}
    </Card>
  );
}
