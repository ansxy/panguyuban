import React, { useEffect, useState } from "react";
import { rosterRemove, rosterStatus, rosterSync, type RosterTargetStatus } from "./api";
import { usePersisted } from "./persisted";
import {
  estimateTokens,
  formatDispatchSnippet,
  MODEL_TIERS,
  newBlankAgent,
  parseRoster,
  slugifyAgent,
  TOOL_ACCESS,
  type ModelTier,
  type RosterAgent,
  type ToolAccess,
} from "./roster_data";

export function useRoster() {
  const [agents, setAgents, loaded, error] = usePersisted<RosterAgent[]>("roster", "", parseRoster, []);
  return { agents, setAgents, loaded, error };
}

export type RosterState = ReturnType<typeof useRoster>;

function statusLabel(state: RosterTargetStatus["state"]): string {
  switch (state) {
    case "in_sync":
      return "In sync";
    case "out_of_date":
      return "Out of date";
    case "not_written":
      return "Not written";
    case "not_installed":
      return "Not installed";
    default:
      return "Error";
  }
}

/** Left pane list for Agents -> Roster. */
export function RosterList(props: {
  roster: RosterState;
  selectedId: string;
  onSelect: (id: string) => void;
}) {
  const { agents, setAgents, loaded, error } = props.roster;
  const [query, setQuery] = useState("");

  const q = query.trim().toLowerCase();
  const visible = agents.filter(
    (a) =>
      !q ||
      a.slug.toLowerCase().includes(q) ||
      a.trigger.toLowerCase().includes(q)
  );

  function addNew() {
    const fresh = newBlankAgent(agents);
    setAgents([fresh, ...agents]);
    props.onSelect(fresh.id);
  }

  return (
    <>
      <div className="roster-bar">
        <label htmlFor="roster-search" className="visually-hidden">
          Filter specialists
        </label>
        <input
          id="roster-search"
          name="roster-search"
          type="search"
          autoComplete="off"
          inputMode="search"
          className="input-field"
          placeholder="Filter specialists…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button type="button" className="btn btn--primary" onClick={addNew}>
          New agent
        </button>
      </div>

      {error && <p className="agent-error">Could not load roster: {error}</p>}

      {!loaded ? (
        <p className="agent-empty">Loading parked specialists…</p>
      ) : visible.length === 0 ? (
        <p className="agent-empty">
          {agents.length === 0
            ? "No specialists parked yet. Create one to define a reusable persona for Claude Code and Antigravity."
            : "No specialists match this filter."}
        </p>
      ) : (
        <ul className="ticket-rows">
          {visible.map((a) => {
            const selected = a.id === props.selectedId;
            return (
              <li key={a.id}>
                <button
                  type="button"
                  className="ticket-row"
                  data-selected={selected ? "true" : "false"}
                  aria-current={selected ? "true" : undefined}
                  onClick={() => props.onSelect(a.id)}
                >
                  <span className="ticket-row-top">
                    <span className="ticket-row-key">{a.slug || "untitled"}</span>
                    <span className="agents-since">
                      {a.tools === "read_only" ? "Read-only" : a.model}
                    </span>
                  </span>
                  <span className="agents-meta-path">
                    {a.trigger || "No trigger line yet"}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

/** Right pane editor & harness sync controls for the selected specialist. */
export function RosterDetail(props: {
  roster: RosterState;
  selectedId: string;
  onSelect: (id: string) => void;
  focusButton: React.ReactNode;
}) {
  const { agents, setAgents } = props.roster;
  const active = agents.find((a) => a.id === props.selectedId) ?? agents[0];
  const [statuses, setStatuses] = useState<RosterTargetStatus[]>([]);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setConfirmDelete(false);
    setNote("");
  }, [active?.id]);

  useEffect(() => {
    if (!active || !slugifyAgent(active.slug)) {
      setStatuses([]);
      return;
    }
    let live = true;
    const timer = window.setTimeout(() => {
      rosterStatus({
        slug: slugifyAgent(active.slug),
        trigger: active.trigger,
        model: active.model,
        tools: active.tools,
        prompt: active.prompt,
      })
        .then((next) => live && setStatuses(next))
        .catch(() => live && setStatuses([]));
    }, 180);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [active?.id, active?.slug, active?.trigger, active?.model, active?.tools, active?.prompt]);

  if (!active) {
    return (
      <div className="state-box">
        <h2>Agent parking lot</h2>
        <p className="lead">
          Park reusable specialist personas here. Sync once so leaders call them by name and spawn fresh subagents without rewriting role prompts.
        </p>
        <button
          type="button"
          className="btn btn--primary"
          onClick={() => {
            const fresh = newBlankAgent(agents);
            setAgents([fresh, ...agents]);
            props.onSelect(fresh.id);
          }}
        >
          New agent
        </button>
      </div>
    );
  }

  function patch(changes: Partial<RosterAgent>) {
    setAgents((list) =>
      list.map((a) => (a.id === active.id ? { ...a, ...changes, updatedAt: Date.now() } : a))
    );
  }

  function duplicate() {
    const copy: RosterAgent = {
      ...active,
      id: crypto.randomUUID?.() ?? `r-${Date.now()}`,
      slug: slugifyAgent(`${active.slug}-copy`),
      targets: { ...active.targets },
      updatedAt: Date.now(),
    };
    setAgents([copy, ...agents]);
    props.onSelect(copy.id);
  }

  async function removeAgent() {
    setBusy(true);
    setConfirmDelete(false);
    try {
      const slug = slugifyAgent(active.slug);
      if (slug) await rosterRemove(slug);
      const remaining = agents.filter((a) => a.id !== active.id);
      setAgents(remaining);
      props.onSelect(remaining[0]?.id ?? "");
    } catch (err) {
      const msg = String(err);
      setNote(msg);
      // ponytail: an unmanaged same-slug file can never be removed by us, so drop the entry anyway.
      if (/unmanaged/i.test(msg)) {
        const remaining = agents.filter((a) => a.id !== active.id);
        setAgents(remaining);
        props.onSelect(remaining[0]?.id ?? "");
      }
    } finally {
      setBusy(false);
    }
  }

  async function saveAndSync() {
    const slug = slugifyAgent(active.slug);
    if (!slug) {
      setNote("Enter a lowercase name (letters, digits, hyphens) first.");
      return;
    }
    if (slug !== active.slug) patch({ slug });
    setBusy(true);
    setNote("");
    try {
      const enabled = Object.entries(active.targets)
        .filter(([, on]) => on)
        .map(([id]) => id);
      const next = await rosterSync(
        {
          slug,
          trigger: active.trigger,
          model: active.model,
          tools: active.tools,
          prompt: active.prompt,
        },
        enabled
      );
      setStatuses(next);
      const syncedCount = next.filter((s) => s.state === "in_sync").length;
      setNote(`Synced ${slug} to ${syncedCount} harness${syncedCount === 1 ? "" : "es"}`);
    } catch (err) {
      setNote(String(err));
    } finally {
      setBusy(false);
    }
  }

  async function copyCall() {
    try {
      await navigator.clipboard.writeText(formatDispatchSnippet(active));
      setNote(`Copied call snippet for ${slugifyAgent(active.slug) || "specialist"}`);
    } catch (err) {
      setNote(String(err));
    }
  }

  const leaderTokens = estimateTokens(`${active.slug} ${active.trigger}`) + 10;
  const subagentTokens = estimateTokens(active.prompt);

  return (
    <>
      <div className="pane-header">
        <div>
          <h2>{active.slug || "Untitled specialist"}</h2>
          <span className="measured">
            ~{leaderTokens} tokens in leader, ~{subagentTokens} tokens when spawned
          </span>
        </div>
        <div className="pane-tools">
          <button type="button" className="btn" disabled={busy} onClick={duplicate}>
            Duplicate
          </button>
          {confirmDelete ? (
            <>
              <button type="button" className="btn btn--danger" disabled={busy} onClick={() => void removeAgent()}>
                Confirm delete
              </button>
              <button type="button" className="btn" disabled={busy} onClick={() => setConfirmDelete(false)}>
                Cancel
              </button>
            </>
          ) : (
            <button type="button" className="btn btn--danger" disabled={busy} onClick={() => setConfirmDelete(true)}>
              Delete
            </button>
          )}
          {props.focusButton}
        </div>
      </div>

      <div className="roster-meta-grid">
        <div className="field-group">
          <label className="field-label" htmlFor="roster-slug">
            Agent name
          </label>
          <input
            id="roster-slug"
            name="roster-slug"
            type="text"
            autoComplete="off"
            spellCheck={false}
            className="input-field"
            placeholder="ts-craftsman"
            value={active.slug}
            onChange={(e) => patch({ slug: e.target.value })}
            onBlur={() => {
              const clean = slugifyAgent(active.slug);
              if (clean && clean !== active.slug) patch({ slug: clean });
            }}
          />
        </div>
        <div className="field-group">
          <label className="field-label" htmlFor="roster-model">
            Model tier
          </label>
          <select
            id="roster-model"
            name="roster-model"
            className="input-field"
            value={active.model}
            onChange={(e) => patch({ model: e.target.value as ModelTier })}
          >
            {MODEL_TIERS.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </div>
        <div className="field-group">
          <label className="field-label" htmlFor="roster-tools">
            Tools
          </label>
          <select
            id="roster-tools"
            name="roster-tools"
            className="input-field"
            value={active.tools}
            onChange={(e) => patch({ tools: e.target.value as ToolAccess })}
          >
            {TOOL_ACCESS.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="field-group">
        <label className="field-label" htmlFor="roster-trigger">
          When to call (leader sees only this line while idle)
        </label>
        <input
          id="roster-trigger"
          name="roster-trigger"
          type="text"
          autoComplete="off"
          className="input-field"
          placeholder="Strict TypeScript and React implementer for UI and state"
          value={active.trigger}
          onChange={(e) => patch({ trigger: e.target.value })}
        />
      </div>

      <div className="field-group roster-prompt-group">
        <label className="field-label" htmlFor="roster-prompt">
          Personality and rules (loaded only inside this fresh subagent)
        </label>
        <textarea
          id="roster-prompt"
          name="roster-prompt"
          className="input-field roster-prompt"
          rows={10}
          placeholder="You are a senior TypeScript and React engineer. Prefer strict types, keep diffs small, and run tsc before reporting done."
          value={active.prompt}
          onChange={(e) => patch({ prompt: e.target.value })}
        />
      </div>

      <div className="roster-targets">
        <span className="field-label">Sync to coding harnesses</span>
        <ul className="roster-target-list">
          {(statuses.length > 0
            ? statuses
            : [
                { id: "claude", label: "Claude Code", path: `~/.claude/agents/${slugifyAgent(active.slug) || "name"}.md`, state: "not_written" as const, detail: null, written: false },
                { id: "antigravity", label: "Antigravity", path: `~/.gemini/config/skills/agent-${slugifyAgent(active.slug) || "name"}/SKILL.md`, state: "not_written" as const, detail: null, written: false },
                { id: "codex", label: "Codex", path: `~/.codex/skills/agent-${slugifyAgent(active.slug) || "name"}/SKILL.md`, state: "not_written" as const, detail: null, written: false },
              ]
          ).map((t) => {
            const on = !!active.targets[t.id];
            return (
              <li key={t.id} className="roster-target-row">
                <label className="criterion">
                  <input
                    type="checkbox"
                    checked={on}
                    disabled={t.state === "not_installed"}
                    onChange={() =>
                      patch({ targets: { ...active.targets, [t.id]: !on } })
                    }
                  />
                  <span>{t.label}</span>
                </label>
                <span className="memory-path">{t.path}</span>
                <span
                  className={
                    t.state === "in_sync"
                      ? "chip chip--ok"
                      : t.state === "error"
                        ? "chip chip--bad"
                        : t.state === "out_of_date"
                          ? "chip chip--person"
                          : "chip"
                  }
                  title={t.detail ?? undefined}
                >
                  {statusLabel(t.state)}
                </span>
              </li>
            );
          })}
        </ul>
      </div>

      <div className="action-bar">
        <div className="action-group">
          <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void saveAndSync()}>
            Save &amp; sync
          </button>
          <button type="button" className="btn" disabled={busy} onClick={() => void copyCall()}>
            Copy call
          </button>
        </div>
        <span className="measured" role="status">
          {note}
        </span>
      </div>
    </>
  );
}
