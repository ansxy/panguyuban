import React, { useEffect, useRef, useState } from "react";
import { serviceMapMapping, serviceMapOpen, serviceMapSaveMapping, serviceMapTestPattern, termOpenTarget } from "./api";
import { shortPath } from "./Agents";
import { externalName, needsRescan, type Mapping, type MappingFile, type PatternKind, type PatternRule, type PatternTest, type ServiceMap, type Unmapped } from "./service_map_logic";

const EXTERNAL = "external:";

/**
 * The mapping file and the one way to change it. Shared by the map, the unmapped list and the
 * mapping panel, so they always save against the same version of the file.
 */
export function useMapping(root: string | null, map: ServiceMap | null, onChanged: (rescan: boolean) => void) {
  const [file, setFile] = useState<MappingFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Bumped by every read and save, so an answer that arrives late never replaces a newer one.
  const turn = useRef(0);

  // A new map was made with the file as it is now, so the file is read again with it.
  useEffect(() => {
    const t = ++turn.current;
    setError(null);
    setSaving(false);
    if (!root) return setFile(null);
    serviceMapMapping(root)
      .then((f) => void (turn.current === t && setFile(f)))
      .catch((err) => void (turn.current === t && setError(String(err))));
  }, [root, map]);

  async function save(change: (m: Mapping) => Mapping): Promise<boolean> {
    if (!root || !file || file.error || saving) return false;
    const t = ++turn.current;
    const mapping = change(file.mapping);
    setSaving(true);
    try {
      const hash = await serviceMapSaveMapping(root, mapping, file.hash);
      if (turn.current !== t) return false;
      setFile({ mapping, hash, error: null });
      setError(null);
      onChanged(needsRescan(file.mapping, mapping));
      return true;
    } catch (err) {
      if (turn.current === t) setError(String(err));
      return false;
    } finally {
      if (turn.current === t) setSaving(false);
    }
  }

  async function reload() {
    if (!root) return;
    const t = ++turn.current;
    try {
      const next = await serviceMapMapping(root);
      if (turn.current !== t) return;
      setFile(next);
      setError(null);
      if (!next.error) onChanged(!file || needsRescan(file.mapping, next.mapping));
    } catch (err) {
      if (turn.current === t) setError(String(err));
    }
  }

  async function open() {
    if (!root) return;
    try {
      await termOpenTarget(`${root}/.panguyuban/service-map.json`, root);
    } catch (err) {
      setError(String(err));
    }
  }

  return { file, error, saving, save, reload, open };
}
export type MappingStore = ReturnType<typeof useMapping>;

/** A broken file, or a save that did not go through. Nothing is saved until it is sorted out. */
export function MappingAlert({ store }: { store: MappingStore }) {
  const text = store.file?.error ?? store.error;
  if (!text) return null;
  return (
    <div className="sm-warn" role="alert">
      <span>{text}</span>
      {store.file?.hash && (
        <button type="button" className="btn" onClick={() => void store.open()}>
          Open file
        </button>
      )}
      <button type="button" className="btn" onClick={() => void store.reload()}>
        Reload
      </button>
    </div>
  );
}

const externalsOf = (m: Mapping | undefined) =>
  [...new Set([...Object.values(m?.names ?? {}), ...(m?.links ?? []).flatMap((l) => [l.from, l.to])])].filter((v) => v.startsWith(EXTERNAL)).sort();

function targetLabel(value: string, projects: string[]): string {
  if (value === "ignore") return "ignored";
  if (value.startsWith(EXTERNAL)) return `${value.slice(EXTERNAL.length)} (external)`;
  return projects.includes(value) ? value : `${value} (not found)`;
}

/** A project, an external system (existing or new) or, for names, "ignore". */
function TargetPicker(props: { label: string; value: string; projects: string[]; externals: string[]; ignore?: boolean; onChange: (v: string) => void }) {
  const { label, value, projects, externals, onChange } = props;
  const [typing, setTyping] = useState(false);
  const custom = typing && value.startsWith(EXTERNAL);
  return (
    <>
      <select
        className="input-field"
        aria-label={label}
        value={custom ? EXTERNAL : value}
        onChange={(e) => {
          setTyping(e.target.value === EXTERNAL);
          onChange(e.target.value);
        }}
      >
        <option value="">{label}…</option>
        {projects.map((p) => (
          <option key={p}>{p}</option>
        ))}
        {externals.map((x) => (
          <option key={x} value={x}>
            {targetLabel(x, projects)}
          </option>
        ))}
        <option value={EXTERNAL}>New external system…</option>
        {props.ignore && <option value="ignore">Ignore</option>}
      </select>
      {custom && (
        <input
          className="input-field"
          aria-label={`${label}: external system name`}
          placeholder="Payments"
          value={value.slice(EXTERNAL.length)}
          onChange={(e) => onChange(EXTERNAL + e.target.value)}
        />
      )}
    </>
  );
}

const complete = (target: string) => target.trim() !== "" && target.trim() !== EXTERNAL;

/** One base-URL variable without a project, and the three ways to settle it. */
export function UnmappedRow({ item, projects, store, disabled }: { item: Unmapped; projects: string[]; store: MappingStore; disabled: boolean }) {
  const [label, setLabel] = useState<string | null>(null);
  async function set(value: string) {
    // The row is gone once it is mapped, so focus goes to the list it was in.
    if (await store.save((m) => ({ ...m, names: { ...m.names, [item.name]: value } }))) document.querySelector<HTMLElement>(".sm-unmapped summary")?.focus();
  }
  return (
    <div className="sm-item">
      <span className="sm-item-text">
        <code>{item.name}</code>
        <span className="sm-loc">
          {item.calls} {item.calls === 1 ? "call" : "calls"} from {item.projects.join(", ")}
        </span>
      </span>
      {label === null ? (
        <>
          <select className="input-field" aria-label={`Project for ${item.name}`} value="" disabled={disabled} onChange={(e) => void set(e.target.value)}>
            <option value="">Project…</option>
            {projects.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </select>
          <button type="button" className="btn" disabled={disabled} onClick={() => setLabel(externalName(item.name))}>
            External
          </button>
          <button type="button" className="btn" disabled={disabled} onClick={() => void set("ignore")}>
            Ignore
          </button>
        </>
      ) : (
        <form
          className="sm-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (label.trim()) void set(EXTERNAL + label.trim());
          }}
        >
          <input className="input-field" autoFocus aria-label={`External system name for ${item.name}`} value={label} onChange={(e) => setLabel(e.target.value)} />
          <button type="submit" className="btn btn--primary" disabled={disabled || !label.trim()}>
            Save
          </button>
          <button type="button" className="btn" onClick={() => setLabel(null)}>
            Cancel
          </button>
        </form>
      )}
    </div>
  );
}

const KINDS: Record<PatternKind, { label: string; hole: string; example: string }> = {
  call: { label: "HTTP call", hole: "$PATH", example: "this.call($PATH, $$$)" },
  target: { label: "Base URL variable", hole: "$TARGET", example: "super(process.env.$TARGET, $$$)" },
  endpoint: { label: "Endpoint", hole: "$PATH", example: "this.addRoute($METHOD, $PATH, $$$)" },
  prefix: { label: "Endpoint prefix", hole: "$PATH", example: "super({ path: $PATH, $$$ })" },
  publish: { label: "Publishes an event", hole: "$TOPIC", example: "this.bus.publish(TOPICS.$TOPIC, $$$)" },
  subscribe: { label: "Subscribes to an event", hole: "$TOPIC", example: "super({ topic: TOPICS.$TOPIC, $$$ })" },
};
const LANGS = { ts: "TypeScript, JS", go: "Go", python: "Python" } as const;
const EMPTY = { kind: "call" as PatternKind, lang: "ts" as keyof typeof LANGS, match: "", method: "" };

function Patterns({ root, map, store, disabled }: { root: string; map: ServiceMap | null; store: MappingStore; disabled: boolean }) {
  const [draft, setDraft] = useState(EMPTY);
  // The pattern being edited, not its place in the list: the file can change by hand meanwhile.
  const [editing, setEditing] = useState<PatternRule | null>(null);
  const [testing, setTesting] = useState(false);
  // Kept with the draft it belongs to: any edit makes it stale, so an untested pattern cannot be saved.
  const [tested, setTested] = useState<{ key: string; result: PatternTest | null; error: string | null } | null>(null);
  const patterns = store.file?.mapping.patterns ?? [];
  const hasMethod = draft.kind === "call" || draft.kind === "endpoint";
  const rule: PatternRule = { kind: draft.kind, match: draft.match.trim(), lang: draft.lang, ...(hasMethod && draft.method ? { method: draft.method } : {}) };
  const key = JSON.stringify(rule);
  const now = tested?.key === key ? tested : null;
  const set = (part: Partial<typeof EMPTY>) => setDraft({ ...draft, ...part });

  async function test() {
    setTesting(true);
    try {
      setTested({ key, result: await serviceMapTestPattern(root, rule), error: null });
    } catch (err) {
      setTested({ key, result: null, error: String(err) });
    } finally {
      setTesting(false);
    }
  }

  function reset() {
    setDraft(EMPTY);
    setEditing(null);
    setTested(null);
  }

  async function add() {
    const same = JSON.stringify(editing);
    const saved = await store.save((m) => {
      const at = editing ? m.patterns.findIndex((p) => JSON.stringify(p) === same) : -1;
      return { ...m, patterns: at < 0 ? [...m.patterns, rule] : m.patterns.map((p, i) => (i === at ? { ...p, method: undefined, ...rule } : p)) };
    });
    if (saved) reset();
  }

  return (
    <section aria-label="Code patterns">
      <h3>Code patterns</h3>
      <p className="sm-muted">
        Teach the scan how your code makes calls. Write the code as it looks, with <code>{KINDS[draft.kind].hole}</code> where that part goes and <code>$$$</code> for anything else. Common
        routes, <code>fetch</code> and <code>axios</code> already work.
      </p>
      {patterns.map((p, i) => {
        const problem = map?.patternErrors.find((e) => e.startsWith(`'${p.match}': `));
        return (
          <div className="sm-item" key={i}>
            <span className="sm-item-text">
              <code>{p.match}</code>
              <span className="sm-loc">{[KINDS[p.kind].label, LANGS[p.lang ?? "ts"], p.method].filter(Boolean).join(", ")}</span>
              {problem && <span className="sm-problem">{problem.slice(p.match.length + 4)}</span>}
            </span>
            <button
              type="button"
              className="btn"
              aria-label={`Edit pattern ${p.match}`}
              onClick={() => {
                setDraft({ kind: p.kind, lang: p.lang ?? "ts", match: p.match, method: p.method ?? "" });
                setEditing(p);
              }}
            >
              Edit
            </button>
            <button
              type="button"
              className="btn"
              disabled={disabled}
              aria-label={`Remove pattern ${p.match}`}
              onClick={() => {
                reset();
                void store.save((m) => ({ ...m, patterns: m.patterns.filter((_, j) => j !== i) }));
              }}
            >
              Remove
            </button>
          </div>
        );
      })}
      <form
        className="sm-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (rule.match && !testing) void test();
        }}
      >
        <select className="input-field" aria-label="What the pattern finds" value={draft.kind} onChange={(e) => set({ kind: e.target.value as PatternKind })}>
          {Object.entries(KINDS).map(([k, v]) => (
            <option key={k} value={k}>
              {v.label}
            </option>
          ))}
        </select>
        <select className="input-field" aria-label="Language" value={draft.lang} onChange={(e) => set({ lang: e.target.value as keyof typeof LANGS })}>
          {Object.entries(LANGS).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        {hasMethod && (
          <select className="input-field" aria-label="HTTP method" value={draft.method} onChange={(e) => set({ method: e.target.value })}>
            <option value="">Any method</option>
            {["GET", "POST", "PUT", "PATCH", "DELETE"].map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
        )}
        <input
          className="input-field sm-code"
          aria-label="Pattern"
          placeholder={KINDS[draft.kind].example}
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          value={draft.match}
          onChange={(e) => set({ match: e.target.value })}
        />
        <button type="submit" className="btn" disabled={!rule.match || testing}>
          {testing ? "Testing…" : "Test"}
        </button>
        <button type="button" className="btn btn--primary" disabled={disabled || !now?.result} title={now?.result ? undefined : "Test the pattern first"} onClick={() => void add()}>
          {editing === null ? "Add pattern" : "Save pattern"}
        </button>
        {editing !== null && (
          <button type="button" className="btn" onClick={reset}>
            Cancel
          </button>
        )}
      </form>
      <div role="status">
        {now?.error && <p className="sm-problem">{now.error}</p>}
        {now?.result && <p className="sm-muted">{now.result.count === 0 ? "No matches in this folder." : `${now.result.count} ${now.result.count === 1 ? "match" : "matches"}`}</p>}
      </div>
      {!!now?.result?.samples.length && (
        <ul className="sm-list">
          {now.result.samples.map((s, i) => (
            <li key={i}>
              <button type="button" className="sm-row" onClick={() => void serviceMapOpen(root, s.project, s.file, s.line).catch(() => {})}>
                <code>{s.text}</code>
                <span className="sm-loc">
                  {s.project}/{s.file}:{s.line}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Everything in the mapping file: names, links, code patterns and ignored folders. */
export function MappingPanel({ root, map, store, disabled }: { root: string; map: ServiceMap | null; store: MappingStore; disabled: boolean }) {
  const [name, setName] = useState({ variable: "", target: "" });
  const [link, setLink] = useState({ from: "", to: "", note: "" });
  const mapping = store.file?.mapping;
  const projects = map?.projects ?? [];
  const externals = externalsOf(mapping);
  const variable = name.variable.trim();
  const from = link.from.trim();
  const to = link.to.trim();
  const same = (l: { from: string; to: string }, o: { from: string; to: string }) => l.from === o.from && l.to === o.to;

  return (
    <div className="sm-mapping">
      <div className="sm-side-head">
        <span className="sm-muted">
          {store.file?.hash ? "Saved in " : "Created with your first change: "}
          <code>{shortPath(`${root}/.panguyuban/service-map.json`)}</code>. Share that file to share the mapping.
        </span>
        <button type="button" className="btn" disabled={!store.file?.hash} onClick={() => void store.open()}>
          Open file
        </button>
      </div>

      <section aria-label="Names">
        <h3>Names</h3>
        <p className="sm-muted">Which project a base URL variable points to.</p>
        {Object.entries(mapping?.names ?? {}).map(([k, v]) => (
          <div className="sm-item" key={k}>
            <span className="sm-item-text">
              <code>{k}</code>
              <span className="sm-loc">{targetLabel(v, projects)}</span>
            </span>
            <button
              type="button"
              className="btn"
              disabled={disabled}
              aria-label={`Remove name ${k}`}
              onClick={() => void store.save((m) => ({ ...m, names: Object.fromEntries(Object.entries(m.names).filter(([x]) => x !== k)) }))}
            >
              Remove
            </button>
          </div>
        ))}
        <form
          className="sm-form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await store.save((m) => ({ ...m, names: { ...m.names, [variable]: name.target.trim() } }))) setName({ variable: "", target: "" });
          }}
        >
          <input className="input-field" aria-label="Variable name" placeholder="ORDERS_BASE_URL" spellCheck={false} value={name.variable} onChange={(e) => setName({ ...name, variable: e.target.value })} />
          <TargetPicker label="Points to" value={name.target} projects={projects} externals={externals} ignore onChange={(target) => setName({ ...name, target })} />
          <button type="submit" className="btn" disabled={disabled || !variable || !complete(name.target)}>
            Add name
          </button>
        </form>
      </section>

      <section aria-label="Links">
        <h3>Links</h3>
        <p className="sm-muted">Arrows you draw yourself, for connections the code does not show.</p>
        {(mapping?.links ?? []).map((l, i) => (
          <div className="sm-item" key={i}>
            <span className="sm-item-text">
              <span>
                {targetLabel(l.from, projects)} → {targetLabel(l.to, projects)}
              </span>
              {l.note && <span className="sm-loc">{l.note}</span>}
            </span>
            <button
              type="button"
              className="btn"
              disabled={disabled}
              aria-label={`Remove link from ${l.from} to ${l.to}`}
              onClick={() => void store.save((m) => ({ ...m, links: m.links.filter((_, j) => j !== i) }))}
            >
              Remove
            </button>
          </div>
        ))}
        <form
          className="sm-form"
          onSubmit={async (e) => {
            e.preventDefault();
            const next = { from, to, ...(link.note.trim() ? { note: link.note.trim() } : {}) };
            if (await store.save((m) => ({ ...m, links: [...m.links.filter((l) => !same(l, next)), { ...m.links.find((l) => same(l, next)), note: undefined, ...next }] }))) setLink({ from: "", to: "", note: "" });
          }}
        >
          <TargetPicker label="From" value={link.from} projects={projects} externals={externals} onChange={(v) => setLink({ ...link, from: v })} />
          <TargetPicker label="To" value={link.to} projects={projects} externals={externals} onChange={(v) => setLink({ ...link, to: v })} />
          <input className="input-field" aria-label="Note" placeholder="Note, optional" value={link.note} onChange={(e) => setLink({ ...link, note: e.target.value })} />
          <button type="submit" className="btn" disabled={disabled || !complete(from) || !complete(to) || from === to}>
            Add link
          </button>
        </form>
      </section>

      <Patterns root={root} map={map} store={store} disabled={disabled} />

      <section aria-label="Ignored folders">
        <h3>Ignored folders</h3>
        {(mapping?.ignore ?? []).map((f) => (
          <div className="sm-item" key={f}>
            <span className="sm-item-text">{f}</span>
            <button type="button" className="btn" disabled={disabled} aria-label={`Stop ignoring ${f}`} onClick={() => void store.save((m) => ({ ...m, ignore: m.ignore.filter((x) => x !== f) }))}>
              Remove
            </button>
          </div>
        ))}
        <div className="sm-form">
          <select
            className="input-field"
            aria-label="Folder to ignore"
            value=""
            disabled={disabled}
            onChange={(e) => void store.save((m) => ({ ...m, ignore: [...m.ignore, e.target.value] }))}
          >
            <option value="">Ignore a folder…</option>
            {projects
              .filter((p) => !mapping?.ignore.includes(p))
              .map((p) => (
                <option key={p}>{p}</option>
              ))}
          </select>
        </div>
      </section>
    </div>
  );
}
