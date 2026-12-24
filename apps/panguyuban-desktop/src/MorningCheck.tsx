import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  builderAgents,
  morningCheckRun,
  morningCheckSaveConfig,
  morningCheckState,
  type HarnessStatus,
  type MorningCheckConfig,
  type MorningCheckHarness,
  type MorningCheckState,
} from "./api";
import { formatCheckedTime, isMorningCheckDue, localDateKey } from "./morning_check_schedule";

const SCHEDULE_POLL_MS = 60_000;

export interface MorningCheckController {
  state: MorningCheckState;
  loaded: boolean;
  running: boolean;
  runError: string | null;
  saveConfig: (next: MorningCheckConfig) => Promise<void>;
  runNow: () => Promise<void>;
}

const EMPTY_STATE: MorningCheckState = {
  config: { enabled: true, harness: "claude", time: "08:00" },
  lastResult: null,
};

/** Loads morning check state, runs automatically once per day at or after the configured time. */
export function useMorningCheck(): MorningCheckController {
  const [state, setState] = useState<MorningCheckState>(EMPTY_STATE);
  const [loaded, setLoaded] = useState(false);
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const runningRef = useRef(false);
  const failedDateRef = useRef<string | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  const runNow = useCallback(async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    setRunning(true);
    setRunError(null);
    try {
      const next = await morningCheckRun();
      setState(next);
      failedDateRef.current = null;
    } catch (err) {
      failedDateRef.current = localDateKey(new Date());
      setRunError(String(err));
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  }, []);

  const saveConfig = useCallback(async (next: MorningCheckConfig) => {
    const saved = await morningCheckSaveConfig(next);
    setState(saved);
  }, []);

  useEffect(() => {
    let active = true;
    morningCheckState()
      .then((initial) => {
        if (!active) return;
        setState(initial);
        setLoaded(true);
        if (isMorningCheckDue(initial, new Date())) {
          void runNow();
        }
      })
      .catch(() => {
        if (active) setLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [runNow]);

  useEffect(() => {
    if (!loaded) return;
    const timer = setInterval(() => {
      if (!runningRef.current && isMorningCheckDue({ ...stateRef.current, lastFailedDate: failedDateRef.current }, new Date())) {
        void runNow();
      }
    }, SCHEDULE_POLL_MS);
    return () => clearInterval(timer);
  }, [loaded, runNow]);

  return { state, loaded, running, runError, saveConfig, runNow };
}

function harnessLabel(harness: string): string {
  return harness === "antigravity" ? "Antigravity" : "Claude";
}

/** Settings section: configure the daily Node.js vulnerability check. */
export function MorningCheckSettings({ check }: { check: MorningCheckController }) {
  const [agents, setAgents] = useState<HarnessStatus[]>([]);
  const [status, setStatus] = useState("");
  const { config, lastResult } = check.state;

  useEffect(() => {
    builderAgents().then(setAgents).catch(() => setAgents([]));
  }, []);

  async function update(patch: Partial<MorningCheckConfig>) {
    setStatus("");
    try {
      await check.saveConfig({ ...config, ...patch });
      setStatus("Saved.");
    } catch (err) {
      setStatus(`Could not save: ${String(err)}`);
    }
  }

  const available = (h: MorningCheckHarness) =>
    agents.find((a) => a.harness === h)?.available;

  return (
    <section className="settings-section">
      <div className="settings-aside">
        <h2>Morning check</h2>
        <p>
          Checks the latest Node.js security advisories once every morning when Panguyuban is open,
          and puts a summary on Overview.
        </p>
      </div>
      <div className="settings-body">
        <div className="field-group">
          <div className="morning-setting-row">
            <button
              type="button"
              role="switch"
              className="switch"
              aria-checked={config.enabled}
              aria-label="Daily Node.js vulnerability check"
              onClick={() => void update({ enabled: !config.enabled })}
            />
            <div className="morning-setting-text">
              <span className="field-label">Node.js security news</span>
              <span className="field-help">
                Fetches the official Node.js vulnerability feed and asks your agent to summarize it.
              </span>
            </div>
          </div>
        </div>

        <div className="field-group">
          <label className="field-label" htmlFor="morning-check-harness">
            Agent
          </label>
          <select
            id="morning-check-harness"
            className="input"
            value={config.harness}
            onChange={(e) =>
              void update({
                harness: e.target.value === "antigravity" ? "antigravity" : "claude",
              })
            }
          >
            <option value="claude">
              Claude Code (`claude`)
              {available("claude") === false ? " — not found on PATH" : ""}
            </option>
            <option value="antigravity">
              Antigravity (`agy`)
              {available("antigravity") === false ? " — not found on PATH" : ""}
            </option>
          </select>
          <span className="field-help">
            Which installed CLI agent summarizes the morning briefing.
          </span>
        </div>

        <div className="field-group">
          <label className="field-label" htmlFor="morning-check-time">
            Morning time
          </label>
          <input
            id="morning-check-time"
            type="time"
            className="input morning-time-input"
            value={config.time}
            onChange={(e) => {
              if (e.target.value) void update({ time: e.target.value });
            }}
          />
          <span className="field-help">
            Runs once per day at or after this local time (or when you first open Panguyuban that morning).
          </span>
        </div>

        <div className="settings-save">
          <button
            type="button"
            className="btn"
            disabled={check.running}
            onClick={() => void check.runNow()}
          >
            {check.running ? "Checking…" : "Run now"}
          </button>
          <span className="measured" role="status">
            {status ||
              (check.runError
                ? check.runError
                : lastResult
                  ? `Last checked ${formatCheckedTime(lastResult.checkedAtMs)} via ${harnessLabel(lastResult.harness)}`
                  : "Not run yet")}
          </span>
        </div>
      </div>
    </section>
  );
}

/** Overview card: latest Node.js security summary. */
export function MorningCheckCard({
  check,
  onOpenSettings,
}: {
  check: MorningCheckController;
  onOpenSettings?: () => void;
}) {
  const { config, lastResult } = check.state;
  const err = check.runError ?? lastResult?.error ?? null;
  const highCount =
    lastResult?.advisories.filter((a) =>
      ["critical", "high"].includes(a.severity.toLowerCase())
    ).length ?? 0;

  return (
    <div className="overview-card morning-card">
      <div className="overview-card-head">
        <h2>
          Node.js security
          {lastResult && !err && lastResult.advisories.length > 0 && (
            <span
              className="measured overview-count"
              data-alert={highCount > 0 || undefined}
            >
              {lastResult.advisories.length}
            </span>
          )}
        </h2>
        <div className="morning-card-actions">
          {onOpenSettings && (
            <button type="button" className="btn" onClick={onOpenSettings}>
              Settings
            </button>
          )}
          <button
            type="button"
            className="btn"
            disabled={check.running}
            onClick={() => void check.runNow()}
          >
            {check.running ? "Checking…" : "Run now"}
          </button>
        </div>
      </div>

      {!lastResult && !err && (
        <span className="overview-card-empty">
          {check.running
            ? `Checking Node.js advisories with ${harnessLabel(config.harness)}…`
            : config.enabled
              ? `Scheduled daily at ${config.time} via ${harnessLabel(config.harness)}.`
              : "Morning check is turned off in Settings."}
        </span>
      )}

      {err && (
        <div className="morning-card-error" role="status">
          <strong>Check failed</strong>
          <p>{err}</p>
        </div>
      )}

      {lastResult && !err && (
        <div className="morning-card-body">
          <div className="morning-card-headline">{lastResult.headline}</div>
          {lastResult.summary && (
            <p className="morning-card-summary">{lastResult.summary}</p>
          )}

          {lastResult.latestReleases.length > 0 && (
            <div className="morning-releases" aria-label="Latest Node.js releases">
              {lastResult.latestReleases.map((rel) => (
                <span key={rel} className="chip">
                  {rel}
                </span>
              ))}
            </div>
          )}

          {lastResult.advisories.length > 0 && (
            <ul className="record-list">
              {lastResult.advisories.map((a, idx) => {
                const sev = a.severity.toLowerCase();
                const isSevere = sev === "critical" || sev === "high";
                return (
                  <li key={`${a.cve}-${idx}`} className="record-item">
                    <div className="record-top">
                      <span className="measured">{a.cve}</span>
                      <span className="record-title" title={a.title}>
                        {a.title}
                      </span>
                      {a.severity && a.severity !== "unknown" && (
                        <span className={isSevere ? "chip chip--bad" : "chip"}>
                          {a.severity}
                        </span>
                      )}
                    </div>
                    <span className="record-meta">
                      Affected: {a.affected} · Patched: {a.patched}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}

          <span className="record-meta">
            Checked {formatCheckedTime(lastResult.checkedAtMs)} · {harnessLabel(lastResult.harness)}
            {config.enabled ? ` · Daily ${config.time}` : " · Schedule off"}
          </span>
        </div>
      )}
    </div>
  );
}
