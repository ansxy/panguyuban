import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import cytoscape from "cytoscape";
import { pickLocalPath, serviceMapLoad, serviceMapOpen, serviceMapScan } from "./api";
import { shortPath } from "./Agents";
import { related, searchMap, visibleEdges, type Hit, type Selection, type ServiceMap } from "./service_map_logic";
import { tokenColor } from "./theme";

const ROOT_KEY = "panguyuban.serviceMap.root";

function savedRoot(): string | null {
  try {
    return localStorage.getItem(ROOT_KEY);
  } catch {
    return null;
  }
}

// Node ids are a project name, `external:<label>` or `var:<VARIABLE>`.
const nodeLabel = (id: string) => id.replace(/^(external|var):/, "");
const edgeId = (e: { from: string; to: string; kind: string }) => `${e.from}\0${e.to}\0${e.kind}`;
const KIND_LABEL = { http: "HTTP calls", event: "events", manual: "manual link" } as const;

function graphStyle(): cytoscape.StylesheetJson {
  const c = tokenColor;
  const font = getComputedStyle(document.documentElement).getPropertyValue("--font-body").trim();
  return [
    {
      selector: "node",
      style: {
        label: "data(label)",
        shape: "round-rectangle",
        width: "label",
        height: "label",
        padding: "8px",
        "text-valign": "center",
        "text-halign": "center",
        "font-family": font,
        "font-size": 12,
        color: c("--color-ink"),
        "background-color": c("--color-paper-2"),
        "border-width": 1,
        "border-color": c("--color-rule-2"),
      },
    },
    { selector: "node.outside", style: { "border-style": "dashed" } },
    { selector: "node.match", style: { "border-color": c("--color-accent"), "border-width": 2 } },
    { selector: ".sel", style: { "border-color": c("--color-accent"), "border-width": 3, "line-color": c("--color-accent"), "target-arrow-color": c("--color-accent"), width: 3 } },
    {
      selector: "edge",
      style: {
        // bezier spreads two arrows between the same pair apart, so both can be clicked.
        "curve-style": "bezier",
        width: 1.5,
        "target-arrow-shape": "triangle",
        "arrow-scale": 1,
        "line-color": c("--color-ink-2"),
        "target-arrow-color": c("--color-ink-2"),
        "overlay-padding": 6,
        "font-family": font,
        "font-size": 10,
        color: c("--color-ink-2"),
        "text-background-color": c("--color-paper"),
        "text-background-opacity": 1,
        "text-rotation": "autorotate",
      },
    },
    { selector: "edge.event", style: { "line-style": "dotted", "line-color": c("--color-cool"), "target-arrow-color": c("--color-cool") } },
    {
      selector: "edge.manual",
      style: { "line-style": "dashed", "line-color": c("--color-attention"), "target-arrow-color": c("--color-attention"), label: "data(note)" },
    },
    { selector: ".dim", style: { opacity: 0.15 } },
  ] as unknown as cytoscape.StylesheetJson;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
const perProject = (m: Record<string, number>) =>
  Object.entries(m)
    .map(([p, n]) => `${p} (${n})`)
    .join(", ");

function selectionOf(hit: Hit): Selection {
  if (hit.kind === "project") return { kind: "project", name: hit.label };
  if (hit.kind === "topic") return { kind: "topic", topic: hit.label };
  return { kind: hit.kind, index: hit.index };
}

export function ServiceMapView() {
  const [root, setRoot] = useState<string | null>(savedRoot);
  const [map, setMap] = useState<ServiceMap | null>(null);
  const [loading, setLoading] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [show, setShow] = useState({ http: true, events: true });
  const [sel, setSel] = useState<Selection | null>(null);
  const rootRef = useRef(root);
  rootRef.current = root;
  const canvasRef = useRef<HTMLDivElement>(null);
  const cyRef = useRef<cytoscape.Core | null>(null);

  // Results for a folder that is no longer selected are dropped.
  async function run(forRoot: string, job: () => Promise<ServiceMap | null>) {
    try {
      const next = await job();
      if (rootRef.current !== forRoot) return null;
      setError(null);
      return next;
    } catch (err) {
      if (rootRef.current === forRoot) setError(String(err));
      return null;
    }
  }

  async function scan(r = root) {
    if (!r) return;
    setScanning(true);
    const next = await run(r, () => serviceMapScan(r));
    if (rootRef.current === r) {
      setScanning(false);
      if (next) setMap(next);
    }
  }

  // Task 5 calls this after a mapping change: the cache is resolved with the current mapping.
  async function reload() {
    if (!root) return;
    const next = await run(root, () => serviceMapLoad(root));
    if (next) setMap(next);
  }
  void reload;

  useEffect(() => {
    setMap(null);
    setSel(null);
    setError(null);
    if (!root) return;
    setLoading(true);
    let live = true;
    (async () => {
      const cached = await run(root, () => serviceMapLoad(root));
      if (!live) return;
      setLoading(false);
      if (cached) setMap(cached);
      else if (rootRef.current === root) await scan(root);
    })();
    return () => {
      live = false;
    };
  }, [root]);

  async function chooseFolder() {
    const picked = await pickLocalPath("folder");
    if (!picked || picked === root) return;
    try {
      localStorage.setItem(ROOT_KEY, picked);
    } catch {
      // storage unavailable: the folder lasts until the app closes
    }
    setRoot(picked);
  }

  const edges = useMemo(() => (map ? visibleEdges(map, show) : []), [map, show]);
  const groups = useMemo(() => (map ? searchMap(map, deferredQuery) : []), [map, deferredQuery]);
  const detail = useMemo(() => (map && sel ? related(map, sel) : null), [map, sel]);

  // Rebuild only when the map or the filters change; selection and search only toggle classes below.
  useEffect(() => {
    const el = canvasRef.current;
    if (!map || !el) return;
    const ids = new Set(map.projects);
    edges.forEach((e) => [e.from, e.to].forEach((id) => ids.add(id)));
    const cy = cytoscape({
      container: el,
      elements: [
        ...[...ids].map((id) => ({
          data: { id, label: nodeLabel(id) },
          classes: map.projects.includes(id) ? "" : "outside",
        })),
        ...edges.map((e) => ({
          data: { id: edgeId(e), source: e.from, target: e.to, kind: e.kind, note: e.note ?? "" },
          classes: e.kind,
        })),
      ],
      style: graphStyle(),
      layout: { name: "preset" },
      minZoom: 0.1,
      maxZoom: 3,
    });
    // Same input, same picture: circle first, then a fixed-start cose.
    cy.layout({ name: "circle", animate: false }).run();
    cy.layout({ name: "cose", randomize: false, animate: false, nodeDimensionsIncludeLabels: true } as cytoscape.LayoutOptions).run();
    cy.fit(undefined, 30);
    cy.on("tap", (ev) => {
      if (ev.target === cy) return setSel(null);
      if (ev.target.isNode()) return setSel({ kind: "project", name: ev.target.id() });
      const d = ev.target.data();
      setSel({ kind: "edge", from: d.source, to: d.target, edgeKind: d.kind });
    });
    cyRef.current = cy;
    const resize = new ResizeObserver(() => cy.resize());
    resize.observe(el);
    const theme = new MutationObserver(() => cy.style(graphStyle()));
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      resize.disconnect();
      theme.disconnect();
      cyRef.current = null;
      cy.destroy();
    };
  }, [map, edges]);

  useEffect(() => {
    const cy = cyRef.current;
    if (!cy || !map) return;
    const hits = new Set(groups.map((g) => g.project));
    cy.batch(() => {
      cy.elements().removeClass("dim sel match");
      cy.nodes().forEach((n) => void (hits.has(n.id()) && n.addClass("match")));
      if (!sel || !detail) return;
      const keep = new Set(detail.projects);
      const picked = sel.kind === "edge" ? edgeId({ from: sel.from, to: sel.to, kind: sel.edgeKind }) : null;
      cy.elements().addClass("dim");
      cy.nodes().forEach((n) => void (keep.has(n.id()) && n.removeClass("dim")));
      cy.edges().forEach((e) => {
        const inSet = keep.has(e.source().id()) && keep.has(e.target().id());
        const ok = picked ? e.id() === picked : sel.kind === "project" ? e.source().id() === sel.name || e.target().id() === sel.name : inSet;
        if (ok) e.removeClass("dim");
        if (e.id() === picked) e.addClass("sel");
      });
      if (sel.kind === "project") cy.getElementById(sel.name).addClass("sel");
    });
  }, [map, edges, sel, detail, groups]);

  function zoom(factor: number) {
    const cy = cyRef.current;
    if (!cy) return;
    cy.zoom({ level: cy.zoom() * factor, renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 } });
  }

  async function open(project: string, file: string, line: number) {
    if (!root) return;
    setNotice(null);
    try {
      await serviceMapOpen(root, project, file, line);
    } catch (err) {
      setNotice(String(err));
    }
  }

  function title(s: Selection): string {
    if (!map) return "";
    if (s.kind === "project") return nodeLabel(s.name);
    if (s.kind === "edge") return `${nodeLabel(s.from)} → ${nodeLabel(s.to)}, ${KIND_LABEL[s.edgeKind]}`;
    if (s.kind === "topic") return s.topic;
    if (s.kind === "endpoint") return `${map.endpoints[s.index]?.method ?? ""} ${map.endpoints[s.index]?.path ?? ""}`.trim();
    return map.functions[s.index]?.name ?? "";
  }

  function details(s: Selection) {
    const note = s.kind === "edge" && s.edgeKind === "manual" ? map?.edges.find((e) => e.from === s.from && e.to === s.to && e.kind === "manual")?.note : null;
    const rows = detail?.rows ?? [];
    const order = [...new Set(rows.map((r) => r.group))];
    return (
      <>
        <div className="sm-side-head">
          <h2>{title(s)}</h2>
          <button type="button" className="btn" onClick={() => setSel(null)}>
            Back
          </button>
        </div>
        {s.kind === "edge" && s.edgeKind === "manual" && <p className="sm-muted">{note ? `Manual link: ${note}` : "Manual link"}</p>}
        {rows.length === 0 && s.kind !== "edge" && <p className="sm-muted">Nothing found for this.</p>}
        {order.map((g) => (
          <section key={g} aria-label={g}>
            <h3>{g}</h3>
            <ul className="sm-list">
              {rows
                .filter((r) => r.group === g)
                .map((r, i) => (
                  <li key={i}>
                    <button type="button" className="sm-row" onClick={() => void open(r.loc.project, r.loc.file, r.loc.line)}>
                      <span>{r.label}</span>
                      <span className="sm-loc">
                        {r.loc.project}/{r.loc.file}:{r.loc.line}
                      </span>
                    </button>
                  </li>
                ))}
            </ul>
          </section>
        ))}
      </>
    );
  }

  const busy = loading || scanning;
  const callsLost = map ? Object.values(map.unresolvedCalls).reduce((a, b) => a + b, 0) : 0;
  const eventsLost = map ? Object.values(map.unresolvedEvents).reduce((a, b) => a + b, 0) : 0;

  return (
    <main className="main-stage main-stage--single" onKeyDown={(e) => e.key === "Escape" && setSel(null)}>
      <section className="pane sm-page" aria-label="Service map">
        <div className="sm-bar">
          <button type="button" className="btn" onClick={() => void chooseFolder()} title={root ?? undefined}>
            {root ? shortPath(root) : "Choose folder"}
          </button>
          <button type="button" className="btn" disabled={!root || busy} onClick={() => void scan()}>
            {busy ? "Scanning…" : "Rescan"}
          </button>
          <input
            type="search"
            className="input-field sm-search"
            placeholder="Search function, endpoint, topic…"
            aria-label="Search functions, endpoints and topics"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <label className="sm-check">
            <input type="checkbox" checked={show.http} onChange={(e) => setShow({ ...show, http: e.target.checked })} /> HTTP
          </label>
          <label className="sm-check">
            <input type="checkbox" checked={show.events} onChange={(e) => setShow({ ...show, events: e.target.checked })} /> Events
          </label>
        </div>

        {!root && <p className="sm-muted">Choose the folder that contains your repos.</p>}
        {error && (
          <div className="sm-warn" role="alert">
            <span>{error}</span>
            <button type="button" className="btn" onClick={() => void chooseFolder()}>
              Choose folder
            </button>
          </div>
        )}
        {map?.mappingError && <p className="sm-warn">Mapping file: {map.mappingError}</p>}
        {busy && !map && <p className="sm-muted" role="status">Scanning…</p>}
        {notice && <p className="sm-warn" role="alert">{notice}</p>}

        {map && (
          <>
            <div className="sm-body">
              <div className="sm-canvas-wrap">
                <div
                  ref={canvasRef}
                  className="sm-canvas"
                  role="group"
                  aria-label="Graph of how the projects connect. The list beside it has the same projects and details."
                />
                <div className="sm-zoom">
                  <button type="button" className="btn" aria-label="Zoom in" onClick={() => zoom(1.25)}>+</button>
                  <button type="button" className="btn" aria-label="Zoom out" onClick={() => zoom(0.8)}>−</button>
                  <button type="button" className="btn" aria-label="Fit map to view" onClick={() => cyRef.current?.fit(undefined, 30)}>Fit</button>
                </div>
              </div>
              <aside className="sm-side" aria-label="Details">
                {sel ? (
                  details(sel)
                ) : deferredQuery.trim() ? (
                  groups.length === 0 ? (
                    <p className="sm-muted">No matches.</p>
                  ) : (
                    groups.map((g) => (
                      <section key={g.project} aria-label={g.project}>
                        <h3>{g.project}</h3>
                        <ul className="sm-list">
                          {g.hits.map((h) => (
                            <li key={`${h.kind}${h.index}`}>
                              <button type="button" className="sm-row" onClick={() => setSel(selectionOf(h))}>
                                <span>{h.label}</span>
                                <span className="sm-loc">{h.kind}</span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      </section>
                    ))
                  )
                ) : (
                  <section aria-label="Projects">
                    <h3>Projects</h3>
                    <ul className="sm-list">
                      {map.projects.map((p) => (
                        <li key={p}>
                          <button type="button" className="sm-row" onClick={() => setSel({ kind: "project", name: p })}>
                            {p}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
              </aside>
            </div>
            <div className="sm-foot">
              {map.skippedFiles > 0 && <p>{map.skippedFiles} {plural(map.skippedFiles, "file", "files")} skipped</p>}
              {callsLost > 0 && (
                <p>
                  {callsLost} {plural(callsLost, "call has", "calls have")} no known target: {perProject(map.unresolvedCalls)}
                </p>
              )}
              {eventsLost > 0 && (
                <p>
                  {eventsLost} {plural(eventsLost, "event has", "events have")} an unknown topic: {perProject(map.unresolvedEvents)}
                </p>
              )}
            </div>
          </>
        )}
      </section>
    </main>
  );
}
