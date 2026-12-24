import React, { useEffect, useMemo, useState } from "react";
import {
  BotConfig,
  BotHarness,
  BotPermissionMode,
  BotRun,
  botsDelete,
  botsDiscoverCapabilities,
  botsList,
  botsRunNow,
  botsRuns,
  botsSave,
  botsStop,
  botsTerminalCommand,
  CapabilityItem,
  DiscoveredCapabilities,
} from "./api";
import { DrillBack, HarnessIcon } from "./Agents";
import { blankBot, CRON_PRESETS, describeCron, isValidCron } from "./bots_logic";
import { useRoster } from "./Roster";
import { Icon } from "./ui";

const EMPTY_CAPS: DiscoveredCapabilities = { skills: [], plugins: [], mcps: [] };

function toggleItem(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

function formatDuration(startMs: number, endMs: number | null): string {
  const s = Math.max(0, Math.round(((endMs ?? Date.now()) - startMs) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

export function useBots(enabled: boolean) {
  const [bots, setBots] = useState<BotConfig[]>([]);
  const [runs, setRuns] = useState<BotRun[]>([]);
  const [caps, setCaps] = useState<DiscoveredCapabilities>(EMPTY_CAPS);
  const [selectedId, setSelectedId] = useState<string>("");
  const [draft, setDraft] = useState<BotConfig | null>(null);
  const [dirty, setDirty] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingCaps, setLoadingCaps] = useState(false);
  const [capsFailed, setCapsFailed] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  async function refreshAll() {
    try {
      const [b, r] = await Promise.all([botsList(), botsRuns()]);
      setBots(b);
      setRuns(r);
      setError(null);
      setDraft((prev) => {
        if (prev || b.length === 0) return prev;
        setSelectedId(b[0].id);
        setDirty(false);
        return b[0];
      });
    } catch (err) {
      setError(String(err));
    }
  }

  async function refreshCaps() {
    setLoadingCaps(true);
    setCapsFailed(false);
    try {
      setCaps(await botsDiscoverCapabilities());
    } catch {
      setCapsFailed(true);
    } finally {
      setLoadingCaps(false);
    }
  }

  useEffect(() => {
    if (!enabled) return;
    void refreshAll();
    void refreshCaps();
  }, [enabled]);

  const runningBotIds = useMemo(() => {
    const ids = new Set<string>();
    for (const r of runs) {
      if (r.status === "running") ids.add(r.botId);
    }
    return ids;
  }, [runs]);

  useEffect(() => {
    if (!enabled) return;
    const intervalMs = runningBotIds.size > 0 ? 3_000 : 15_000;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") {
        void botsRuns().then(setRuns).catch(() => {});
      }
    }, intervalMs);
    return () => clearInterval(timer);
  }, [enabled, runningBotIds.size]);

  function selectBot(bot: BotConfig) {
    setSelectedId(bot.id);
    setDraft(bot);
    setDirty(false);
    setSettingsOpen(false);
    setExpandedRunId(null);
    setStatusMsg(null);
    setError(null);
  }

  function createNew() {
    const fresh = blankBot();
    setSelectedId(fresh.id);
    setDraft(fresh);
    setDirty(true);
    setSettingsOpen(true);
    setExpandedRunId(null);
    setStatusMsg(null);
    setError(null);
  }

  function patchDraft(patch: Partial<BotConfig>) {
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
    setDirty(true);
  }

  async function handleSave(): Promise<BotConfig | null> {
    if (!draft) return null;
    if (draft.schedule.enabled && !isValidCron(draft.schedule.cron)) {
      setError("Cron expression must be 5 valid fields (min hour day month weekday).");
      return null;
    }
    try {
      const savedList = await botsSave(draft);
      setBots(savedList);
      const saved = savedList.find((b) => b.id === draft.id) ?? savedList[savedList.length - 1] ?? null;
      if (saved) {
        setSelectedId(saved.id);
        setDraft(saved);
      }
      setDirty(false);
      setError(null);
      setStatusMsg("Saved");
      return saved;
    } catch (err) {
      setError(String(err));
      return null;
    }
  }

  async function handleDelete() {
    if (!draft) return;
    setConfirmDeleteId(null);
    const name = draft.name || "bot";
    try {
      const next = await botsDelete(draft.id);
      setBots(next);
      const fallback = next[0] ?? null;
      setSelectedId(fallback?.id ?? "");
      setDraft(fallback);
      setDirty(false);
      setStatusMsg(`Deleted ${name}`);
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  }

  function handleDuplicate() {
    if (!draft) return;
    const copy: BotConfig = {
      ...draft,
      id: `bot-${Date.now()}`,
      name: `${draft.name || "Bot"} (copy)`,
      schedule: { ...draft.schedule, enabled: false },
    };
    setSelectedId(copy.id);
    setDraft(copy);
    setDirty(true);
    setSettingsOpen(true);
    setStatusMsg("Duplicated (unsaved)");
  }

  async function handleRun(botId: string) {
    let targetId = botId;
    if (draft && draft.id === botId && dirty) {
      const saved = await handleSave();
      if (!saved) return;
      targetId = saved.id;
    }
    try {
      const run = await botsRunNow(targetId);
      setRuns((prev) => [run, ...prev.filter((r) => r.id !== run.id)]);
      setStatusMsg("Started fresh session");
      setError(null);
    } catch (err) {
      setError(String(err));
    }
  }

  async function handleStop(botId: string) {
    try {
      await botsStop(botId);
      setStatusMsg("Stopping bot…");
      setTimeout(() => void botsRuns().then(setRuns).catch(() => {}), 400);
    } catch (err) {
      setError(String(err));
    }
  }

  async function getTerminalLaunch(): Promise<{ cwd: string; command: string } | null> {
    if (!draft) return null;
    let target = draft;
    if (dirty || !bots.some((b) => b.id === draft.id)) {
      const saved = await handleSave();
      if (!saved) return null;
      target = saved;
    }
    try {
      const command = await botsTerminalCommand(target.id);
      return { cwd: target.cwd || "~", command };
    } catch (err) {
      setError(String(err));
      return null;
    }
  }

  return {
    bots,
    runs,
    caps,
    selectedId,
    draft,
    dirty,
    statusMsg,
    error,
    loadingCaps,
    capsFailed,
    confirmDeleteId,
    setConfirmDeleteId,
    expandedRunId,
    setExpandedRunId,
    settingsOpen,
    setSettingsOpen,
    runningBotIds,
    runningCount: runningBotIds.size,
    refreshCaps,
    selectBot,
    createNew,
    patchDraft,
    handleSave,
    handleDelete,
    handleDuplicate,
    handleRun,
    handleStop,
    getTerminalLaunch,
  };
}

export type BotsState = ReturnType<typeof useBots>;

export function BotsView(props: {
  state: BotsState;
  splitter: React.ReactNode;
  focusButton: React.ReactNode;
  onOpenInTerminal: (cwd: string, command: string) => void;
}) {
  const roster = useRoster();
  const {
    bots,
    runs,
    caps,
    selectedId,
    draft,
    dirty,
    statusMsg,
    error,
    loadingCaps,
    capsFailed,
    confirmDeleteId,
    setConfirmDeleteId,
    expandedRunId,
    setExpandedRunId,
    settingsOpen,
    setSettingsOpen,
    runningBotIds,
    refreshCaps,
    selectBot,
    createNew,
    patchDraft,
    handleSave,
    handleDelete,
    handleDuplicate,
    handleRun,
    handleStop,
    getTerminalLaunch,
  } = props.state;

  // In a narrow panel the list and the detail take turns (see DrillBack).
  const [open, setOpen] = useState(false);
  function newBot() {
    createNew();
    setOpen(true);
  }

  async function handleOpenTerminal() {
    const launch = await getTerminalLaunch();
    if (launch) props.onOpenInTerminal(launch.cwd, launch.command);
  }

  const botRunsList = useMemo(
    () => (draft ? runs.filter((r) => r.botId === draft.id) : []),
    [runs, draft?.id]
  );

  const otherBots = useMemo(
    () => bots.filter((b) => b.id !== draft?.id),
    [bots, draft?.id]
  );

  const assignedValue = draft?.assignedAgent
    ? `${draft.assignedAgent.kind}:${draft.assignedAgent.id}`
    : "";

  const cronValid = draft ? isValidCron(draft.schedule.cron) : true;
  const isDraftRunning = draft ? runningBotIds.has(draft.id) : false;
  const isSavedBot = Boolean(draft && bots.some((b) => b.id === draft.id));
  const showSettings = !isSavedBot || settingsOpen;
  const activeRun =
    botRunsList.find((r) => r.id === expandedRunId) ?? botRunsList[0] ?? null;

  return (
    <>
      <section id="bots-list" className="pane pane--list" aria-label="Bots">
        {props.splitter}
        <div className="pane-header">
          <h1>Bots</h1>
          <div className="pane-tools">
            <button type="button" className="btn btn--primary" onClick={newBot}>
              + New bot
            </button>
          </div>
        </div>

        {bots.length === 0 ? (
          <div className="state-box">
            <p>No bots configured yet.</p>
            <p className="bot-muted">
              Create a specialist bot with its own skills, plugins, MCPs, agent handoff, and cron schedule.
            </p>
            <button type="button" className="btn btn--primary" onClick={newBot}>
              Create your first bot
            </button>
          </div>
        ) : (
          <ul className="ticket-rows">
            {bots.map((bot) => {
              const selected = bot.id === selectedId;
              const running = runningBotIds.has(bot.id);
              const lastRun = runs.find((r) => r.botId === bot.id);
              return (
                <li key={bot.id}>
                  <button
                    type="button"
                    className="ticket-row"
                    data-selected={selected ? "true" : "false"}
                    aria-current={selected ? "true" : undefined}
                    onClick={() => {
                      selectBot(bot);
                      setOpen(true);
                    }}
                  >
                    <span className="ticket-row-top">
                      <span className="agents-name bot-row-title">
                        <HarnessIcon harness={bot.harness} />
                        <span>{bot.name || "Untitled bot"}</span>
                      </span>
                      <span className="bot-pill" data-status={running ? "running" : lastRun?.status ?? "idle"}>
                        {running ? "Running" : lastRun ? lastRun.status : "Ready"}
                      </span>
                    </span>
                    <span className="agents-meta">
                      <span>{bot.schedule.enabled ? describeCron(bot.schedule.cron) : "Manual"}</span>
                      {bot.mcps.length > 0 && <span>{bot.mcps.length} MCP</span>}
                      {bot.skills.length > 0 && <span>{bot.skills.length} skill</span>}
                      {bot.plugins.length > 0 && <span>{bot.plugins.length} plugin</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="pane pane--detail" data-drill={open ? "open" : "closed"} aria-label="Bot configuration">
        <DrillBack open={open} label="Bots" onBack={() => setOpen(false)} />
        {!draft ? (
          <div className="bots-detail">
            <header className="bot-detail-head">
              <div>
                <h2 className="bot-detail-title">Bot details</h2>
              </div>
              <div className="bot-detail-actions">{props.focusButton}</div>
            </header>
            <div className="state-box">
              <p>{bots.length === 0 ? "Bot settings and run history appear here." : "Select a bot to see its settings."}</p>
            </div>
          </div>
        ) : (
          <div className="bots-detail">
            <header className="bot-detail-head">
              <div>
                <h2 className="bot-detail-title">
                  <HarnessIcon harness={draft.harness} />
                  <span>{draft.name || "New bot"}</span>
                </h2>
                <div className="bot-detail-sub">
                  {draft.description && <span className="bot-muted">{draft.description}</span>}
                  {isSavedBot && (
                    <span className="bot-muted">
                      {draft.schedule.enabled ? describeCron(draft.schedule.cron) : "Manual"}
                    </span>
                  )}
                  {statusMsg && <span className="bot-muted">· {statusMsg}</span>}
                </div>
                {error && <p className="bot-error">{error}</p>}
              </div>
              <div className="bot-detail-actions">
                {props.focusButton}
                {isDraftRunning ? (
                  <button type="button" className="btn btn--danger" onClick={() => void handleStop(draft.id)}>
                    Stop
                  </button>
                ) : (
                  <button type="button" className="btn btn--primary" onClick={() => void handleRun(draft.id)}>
                    Run now
                  </button>
                )}
                <button type="button" className="btn" onClick={() => void handleOpenTerminal()}>
                  Open in terminal
                </button>
                {isSavedBot && (
                  <button
                    type="button"
                    className="btn"
                    aria-pressed={showSettings}
                    onClick={() => setSettingsOpen((v) => !v)}
                  >
                    <Icon name="settings" size={13} /> {showSettings ? "Results" : "Settings"}
                  </button>
                )}
              </div>
            </header>

            {!showSettings ? (
              <section className="bot-results-stage" aria-label="Bot run results">
                {botRunsList.length === 0 ? (
                  <div className="state-box">
                    <p>No runs recorded for this bot yet.</p>
                    <p className="bot-muted">
                      Click Run now to start a fresh {draft.harness === "claude" ? "Claude" : "Antigravity"} session, or adjust its schedule in Settings.
                    </p>
                    <div className="bot-detail-actions">
                      <button type="button" className="btn btn--primary" onClick={() => void handleRun(draft.id)}>
                        Run now
                      </button>
                      <button type="button" className="btn" onClick={() => setSettingsOpen(true)}>
                        <Icon name="settings" size={13} /> Settings
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="bot-run-strip" role="tablist" aria-label="Recent runs">
                      {botRunsList.map((r) => {
                        const active = activeRun?.id === r.id;
                        return (
                          <button
                            key={r.id}
                            type="button"
                            role="tab"
                            aria-selected={active}
                            className="bot-run-tab"
                            data-active={active || undefined}
                            onClick={() => setExpandedRunId(r.id)}
                          >
                            <span className="bot-pill" data-status={r.status}>
                              {r.status}
                            </span>
                            <span>{r.targetLabel ?? r.trigger}</span>
                            <span className="bot-muted">{formatTime(r.startedAtMs)}</span>
                            <span className="measured">{formatDuration(r.startedAtMs, r.finishedAtMs)}</span>
                          </button>
                        );
                      })}
                    </div>
                    {activeRun && (
                      <div className="bot-result-card">
                        <div className="bot-result-meta">
                          <span className="bot-pill" data-status={activeRun.status}>
                            {activeRun.status}
                          </span>
                          <span>{activeRun.targetLabel ?? activeRun.trigger}</span>
                          <span className="bot-muted">
                            {new Date(activeRun.startedAtMs).toLocaleString()}
                          </span>
                          <span className="measured">
                            {formatDuration(activeRun.startedAtMs, activeRun.finishedAtMs)}
                          </span>
                        </div>
                        {activeRun.error && <p className="bot-error">{activeRun.error}</p>}
                        <pre className="bot-result-output">
                          {activeRun.status === "running" && !activeRun.output
                            ? "Running fresh session…"
                            : activeRun.output || "(no output)"}
                        </pre>
                      </div>
                    )}
                  </>
                )}
              </section>
            ) : (
              <>
                <div className="bot-settings-bar">
                  <button
                    type="button"
                    className="btn btn--primary"
                    disabled={!dirty && isSavedBot}
                    onClick={() => void handleSave()}
                  >
                    Save settings
                  </button>
                  <button type="button" className="btn" onClick={handleDuplicate}>
                    Duplicate
                  </button>
                  {isSavedBot &&
                    (confirmDeleteId === draft.id ? (
                      <>
                        <button
                          type="button"
                          className="btn btn--danger"
                          title="Removes this bot's config and cron schedule"
                          onClick={() => void handleDelete()}
                        >
                          Confirm delete
                        </button>
                        <button type="button" className="btn" onClick={() => setConfirmDeleteId(null)}>
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button type="button" className="btn btn--danger" onClick={() => setConfirmDeleteId(draft.id)}>
                        Delete bot
                      </button>
                    ))}
                </div>

            <section className="bot-section">
              <h3>Configuration</h3>
              <div className="bot-grid">
                <label className="field-group">
                  <span className="field-label">Name</span>
                  <input
                    className="input-field"
                    type="text"
                    value={draft.name}
                    placeholder="e.g. PR Reviewer"
                    onChange={(e) => patchDraft({ name: e.target.value })}
                  />
                </label>
                <label className="field-group">
                  <span className="field-label">Description</span>
                  <input
                    className="input-field"
                    type="text"
                    value={draft.description}
                    placeholder="Short 1-line summary"
                    onChange={(e) => patchDraft({ description: e.target.value })}
                  />
                </label>
                <label className="field-group">
                  <span className="field-label">Harness</span>
                  <select
                    className="input-field"
                    value={draft.harness}
                    onChange={(e) => patchDraft({ harness: e.target.value as BotHarness })}
                  >
                    <option value="claude">Claude Code</option>
                    <option value="antigravity">Antigravity (agy)</option>
                  </select>
                </label>
                <label className="field-group">
                  <span className="field-label">Permission mode</span>
                  <select
                    className="input-field"
                    value={draft.permissionMode}
                    onChange={(e) => patchDraft({ permissionMode: e.target.value as BotPermissionMode })}
                  >
                    <option value="read_only">Read-only (safe)</option>
                    <option value="auto">Auto-approve edits</option>
                    <option value="bypass">Full bypass (unattended)</option>
                  </select>
                </label>
                <label className="field-group">
                  <span className="field-label">Model (optional)</span>
                  <input
                    className="input-field"
                    type="text"
                    value={draft.model ?? ""}
                    placeholder="Default model"
                    onChange={(e) => patchDraft({ model: e.target.value.trim() || null })}
                  />
                </label>
                <label className="field-group">
                  <span className="field-label">Working folder</span>
                  <input
                    className="input-field"
                    type="text"
                    value={draft.cwd}
                    placeholder="~ or /path/to/repo"
                    onChange={(e) => patchDraft({ cwd: e.target.value })}
                  />
                </label>
              </div>
              <label className="field-group">
                <span className="field-label">Specialty prompt</span>
                <textarea
                  className="input-field"
                  rows={4}
                  value={draft.specialtyPrompt}
                  placeholder="Who this bot is, rules, and expertise (like Agents Roster)…"
                  onChange={(e) => patchDraft({ specialtyPrompt: e.target.value })}
                />
              </label>
              <label className="field-group">
                <span className="field-label">Task prompt</span>
                <textarea
                  className="input-field"
                  rows={3}
                  value={draft.taskPrompt}
                  placeholder="What this bot does on each scheduled or manual run…"
                  onChange={(e) => patchDraft({ taskPrompt: e.target.value })}
                />
              </label>
            </section>

            <section className="bot-section">
              <div className="bot-section-head">
                <h3>Capabilities</h3>
                <button type="button" className="btn" disabled={loadingCaps} onClick={() => void refreshCaps()}>
                  <Icon name="refresh" size={12} /> {loadingCaps ? "Scanning…" : "Refresh"}
                </button>
                {capsFailed && !loadingCaps && (
                  <span className="field-help" role="status">
                    Couldn't scan skills/plugins.{" "}
                    <button type="button" className="btn" onClick={() => void refreshCaps()}>
                      Retry
                    </button>
                  </span>
                )}
              </div>
              <CapabilityChecklist
                title="Skills"
                items={caps.skills}
                selected={draft.skills}
                valueOf={(i) => i.name}
                onToggle={(v) => patchDraft({ skills: toggleItem(draft.skills, v) })}
              />
              <CapabilityChecklist
                title="Plugins"
                items={caps.plugins}
                selected={draft.plugins}
                valueOf={(i) => i.path}
                onToggle={(v) => patchDraft({ plugins: toggleItem(draft.plugins, v) })}
              />
              <CapabilityChecklist
                title="MCP servers"
                items={caps.mcps}
                selected={draft.mcps}
                valueOf={(i) => i.name}
                onToggle={(v) => patchDraft({ mcps: toggleItem(draft.mcps, v) })}
              />
            </section>

            <section className="bot-section">
              <h3>Assign to Agent</h3>
              <div className="bot-grid">
                <label className="field-group">
                  <span className="field-label">Target agent</span>
                  <select
                    className="input-field"
                    value={assignedValue}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (!v) {
                        patchDraft({ assignedAgent: null });
                        return;
                      }
                      const [kind, ...rest] = v.split(":");
                      const id = rest.join(":");
                      patchDraft({
                        assignedAgent: {
                          kind: kind === "roster" ? "roster" : "bot",
                          id,
                          mode: draft.assignedAgent?.mode ?? "handoff",
                        },
                      });
                    }}
                  >
                    <option value="">None</option>
                    {roster.agents.length > 0 && (
                      <optgroup label="Agents Roster">
                        {roster.agents.map((r) => (
                          <option key={`roster:${r.slug}`} value={`roster:${r.slug}`}>
                            {r.slug}{r.trigger ? ` — ${r.trigger}` : ""}
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {otherBots.length > 0 && (
                      <optgroup label="Other Bots">
                        {otherBots.map((b) => (
                          <option key={`bot:${b.id}`} value={`bot:${b.id}`}>
                            {b.name || b.id}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </label>
                {draft.assignedAgent && (
                  <label className="field-group">
                    <span className="field-label">Mode</span>
                    <select
                      className="input-field"
                      value={draft.assignedAgent.mode}
                      onChange={(e) =>
                        patchDraft({
                          assignedAgent: draft.assignedAgent
                            ? { ...draft.assignedAgent, mode: e.target.value as "handoff" | "delegate" }
                            : null,
                        })
                      }
                    >
                      <option value="handoff">Hand off on finish</option>
                      <option value="delegate">Delegate mid-run</option>
                    </select>
                  </label>
                )}
              </div>
            </section>

            <section className="bot-section">
              <h3>Schedule (Cron)</h3>
              <label className="bot-toggle">
                <input
                  type="checkbox"
                  checked={draft.schedule.enabled}
                  onChange={(e) =>
                    patchDraft({ schedule: { ...draft.schedule, enabled: e.target.checked } })
                  }
                />
                <span>Run on schedule while Panguyuban is open</span>
              </label>
              <div className="bot-presets">
                {CRON_PRESETS.map((p) => (
                  <button
                    key={p.cron}
                    type="button"
                    className="btn"
                    onClick={() => patchDraft({ schedule: { ...draft.schedule, cron: p.cron } })}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              <label className="field-group">
                <span className="field-label">Cron expression (local time: min hour day month weekday)</span>
                <input
                  className="input-field"
                  type="text"
                  value={draft.schedule.cron}
                  onChange={(e) =>
                    patchDraft({ schedule: { ...draft.schedule, cron: e.target.value } })
                  }
                />
                <span className={cronValid ? "bot-muted" : "bot-error"}>
                  {cronValid
                    ? `${describeCron(draft.schedule.cron)} — exits automatically when Panguyuban quits.`
                    : "Invalid 5-field cron expression"}
                </span>
              </label>
            </section>
              </>
            )}
          </div>
        )}
      </section>
    </>
  );
}

function CapabilityChecklist(props: {
  title: string;
  items: CapabilityItem[];
  selected: string[];
  valueOf: (item: CapabilityItem) => string;
  onToggle: (value: string) => void;
}) {
  return (
    <div className="bot-cap-group">
      <div className="bot-cap-head">
        <strong>{props.title}</strong>
        <span className="measured">
          {props.selected.length}/{props.items.length}
        </span>
      </div>
      {props.items.length === 0 ? (
        <p className="bot-muted">None discovered locally.</p>
      ) : (
        <div className="bot-cap-list">
          {props.items.map((item) => {
            const val = props.valueOf(item);
            const checked = props.selected.includes(val);
            return (
              <label key={`${item.harness}:${item.name}:${val}`} className="bot-cap-chip" data-checked={checked || undefined}>
                <input type="checkbox" checked={checked} onChange={() => props.onToggle(val)} />
                <span>{item.name}</span>
                <span className="bot-muted">{item.harness}</span>
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}
