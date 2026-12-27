import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import cytoscape from "cytoscape";
import { pickLocalPath, serviceMapLoad, serviceMapOpen, serviceMapScan } from "./api";
import { shortPath } from "./Agents";
import { MappingAlert, MappingPanel, UnmappedRow, useMapping } from "./ServiceMapMapping";
import { nodeLabel, related, SEARCH_LIMIT, searchMap, spread, visibleEdges, type DetailRow, type Hit, type Selection, type ServiceMap, type Unmapped } from "./service_map_logic";
import { tokenColor } from "./theme";

const ROOT_KEY = "panguyuban.serviceMap.root";

function savedRoot(): string | null {
  try {
    return localStorage.getItem(ROOT_KEY);
  } catch {
    return null;
  }
}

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
        // "label" sizing is deprecated and stops arrows from drawing; the width is measured once in the build.
        width: "data(w)",
        height: 14,
        padding: "6px",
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
    {
      selector: "edge",
      style: {
        // bezier spreads two arrows between the same pair apart, so both can be clicked.
        "curve-style": "bezier",
        width: 1.2,
        opacity: 0.45,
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
    // Rules apply in order, so these come after everything they override.
    { selector: "edge.strong", style: { opacity: 1 } },
    { selector: "edge.sel", style: { opacity: 1, width: 3, "line-color": c("--color-accent"), "target-arrow-color": c("--color-accent") } },
    { selector: "node.sel", style: { "border-color": c("--color-accent"), "border-width": 3 } },
    { selector: ".dim", style: { opacity: 0.15 } },
    { selector: ".hidden", style: { display: "none" } },
  ] as unknown as cytoscape.StylesheetJson;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);
const perProject = (m: Record<string, number>) =>
  Object.entries(m)
    .map(([p, n]) => `${p} (${n})`)
    .join(", ");

// Box widths follow the names in the theme's font.
function measure(cy: cytoscape.Core) {
  const ctx = document.createElement("canvas").getContext("2d")!;
  ctx.font = `12px ${getComputedStyle(document.documentElement).getPropertyValue("--font-body").trim()}`;
  cy.nodes().forEach((n) => void n.data("w", Math.ceil(ctx.measureText(n.data("label")).width) + 2));
}

// Boxes that are linked go on concentric rings, then get pushed apart; the rest wait in rows below.
function placeNodes(cy: cytoscape.Core) {
  const W = cy.width();
  const H = cy.height();
  const linked = cy.nodes().filter((n) => n.degree(false) > 0);
  const lone = cy.nodes().difference(linked).nodes();
  const cols = Math.max(1, Math.floor(W / 150));
  const rowsRoom = lone.length ? Math.ceil(lone.length / cols) * 34 + 44 : 0;
  linked
    .layout({
      name: "concentric",
      animate: false,
      avoidOverlap: true,
      concentric: (n: cytoscape.NodeSingular) => n.degree(false),
      levelWidth: (ns: cytoscape.NodeCollection) => Math.max(1, ns.maxDegree(false) / 4),
    } as cytoscape.LayoutOptions)
    .run();
  const nodes = linked.nodes().toArray();
  const spots = spread(
    nodes.map((n) => ({ ...n.position(), w: n.outerWidth(), h: n.outerHeight() })),
    W,
    Math.max(H - rowsRoom, 80),
  );
  nodes.forEach((n, i) => n.position(spots[i]));
  const bottom = Math.max(0, ...spots.map((p) => p.y));
  lone.nodes().forEach((n, i) => void n.position({ x: 40 + (i % cols) * 150 + 55, y: bottom + 44 + Math.floor(i / cols) * 34 }));
}

function DetailItem({ row: { label, loc }, open }: { row: DetailRow; open: (project: string, file: string, line: number) => Promise<void> }) {
  if (!loc) return <p className="sm-plain">{label}</p>;
  return (
    <button type="button" className="sm-row" onClick={() => void open(loc.project, loc.file, loc.line)}>
      <span>{label}</span>
      <span className="sm-loc">
        {loc.project}/{loc.file}:{loc.line}
      </span>
    </button>
  );
}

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
  const [mappingOpen, setMappingOpen] = useState(false);
  // Bumped whenever the folder changes: a result from an older run is dropped and cannot touch the busy state.
  const gen = useRef(0);
  const canvasRef = useRef<HTMLDivElement>(null);
  const cyRef = useRef<cytoscape.Core | null>(null);
  // What the user has set by hand: a resize leaves their view alone, and Fit keeps boxes they dragged.
  const held = useRef({ view: false, nodes: false });
  const searchRef = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Where the selection came from: a list row's key, or "canvas". Focus goes back there on Back or Escape.
  const origin = useRef<string | null>(null);
  const focusPending = useRef<"details" | "origin" | null>(null);

  // A new map can reorder endpoints and functions, so the selection goes with the old one.
  function replaceMap(next: ServiceMap) {
    setSel(null);
    setMap(next);
  }

  async function run(job: () => Promise<ServiceMap | null>) {
    const g = gen.current;
    try {
      const next = await job();
      if (gen.current !== g) return null;
      setError(null);
      return next;
    } catch (err) {
      if (gen.current === g) setError(String(err));
      return null;
    }
  }

  async function scan(r = root) {
    if (!r) return;
    const g = gen.current;
    setScanning(true);
    const next = await run(() => serviceMapScan(r));
    if (gen.current !== g) return;
    setScanning(false);
    if (next) replaceMap(next);
  }

  // After a mapping change: what was read is kept and combined with the new mapping, unless the change
  // affects what is read.
  async function mappingChanged(rescan: boolean) {
    if (!root) return;
    if (rescan) return scan();
    const g = gen.current;
    setLoading(true);
    const next = await run(async () => (await serviceMapLoad(root)) ?? serviceMapScan(root));
    if (gen.current !== g) return;
    setLoading(false);
    if (next) replaceMap(next);
  }
  const store = useMapping(root, map, (rescan) => void mappingChanged(rescan));

  useEffect(() => {
    gen.current++;
    setMap(null);
    setSel(null);
    setError(null);
    setScanning(false);
    setLoading(false);
    if (!root) return;
    const g = gen.current;
    setLoading(true);
    (async () => {
      const cached = await run(() => serviceMapLoad(root));
      if (gen.current !== g) return;
      setLoading(false);
      if (cached) setMap(cached);
      else await scan(root);
    })();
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

  const visible = useMemo(() => (map ? new Set(visibleEdges(map, show).map(edgeId)) : new Set<string>()), [map, show]);
  const groups = useMemo(() => (map ? searchMap(map, deferredQuery) : []), [map, deferredQuery]);
  const capped = groups.reduce((n, g) => n + g.hits.length, 0) === SEARCH_LIMIT;
  const detail = useMemo(() => (map && sel ? related(map, sel) : null), [map, sel]);

  // Built only when the map changes: the checkboxes, selection and search just toggle classes below,
  // so zoom, pan and positions stay put.
  useEffect(() => {
    const el = canvasRef.current;
    if (!map || !el) return;
    const ids = new Set(map.projects);
    map.edges.forEach((e) => [e.from, e.to].forEach((id) => ids.add(id)));
    const cy = cytoscape({
      container: el,
      elements: [
        ...[...ids].map((id) => ({
          data: { id, label: nodeLabel(id), w: 0 },
          classes: map.projects.includes(id) ? "" : "outside",
        })),
        ...map.edges.map((e) => ({
          data: { id: edgeId(e), source: e.from, target: e.to, kind: e.kind, note: e.note ?? "" },
          classes: e.kind,
        })),
      ],
      style: graphStyle(),
      layout: { name: "preset" },
      minZoom: 0.1,
      maxZoom: 3,
    });
    cyRef.current = cy;
    held.current = { view: false, nodes: false };
    measure(cy);
    fit();
    cy.on("dragpan scrollzoom pinchzoom", () => void (held.current.view = true));
    cy.on("dragfree", () => void (held.current = { view: true, nodes: true }));
    cy.on("tap", (ev) => {
      origin.current = "canvas";
      // The canvas cannot take focus itself; its wrapper can, so Escape is heard.
      el.parentElement?.focus({ preventScroll: true });
      if (ev.target === cy) return setSel(null);
      if (ev.target.isNode()) return setSel({ kind: "project", name: ev.target.id() });
      const d = ev.target.data();
      setSel({ kind: "edge", from: d.source, to: d.target, edgeKind: d.kind });
    });
    const resize = new ResizeObserver(() => {
      cy.resize();
      if (!held.current.view) fit();
    });
    resize.observe(el);
    const theme = new MutationObserver(() => {
      cy.style(graphStyle());
      measure(cy);
      if (!held.current.view) fit();
    });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => {
      resize.disconnect();
      theme.disconnect();
      cyRef.current = null;
      cy.destroy();
    };
  }, [map]);

  useEffect(() => {
    const cy = cyRef.current;
    if (!cy || !map) return;
    const hits = new Set(groups.map((g) => g.project));
    cy.batch(() => {
      cy.elements().removeClass("dim sel match strong");
      cy.edges().forEach((e) => void e.toggleClass("hidden", !visible.has(e.id())));
      cy.nodes().forEach((n) => void (hits.has(n.id()) && n.addClass("match")));
      if (!sel || !detail) return;
      const keep = new Set(detail.projects);
      const picked = sel.kind === "edge" ? edgeId({ from: sel.from, to: sel.to, kind: sel.edgeKind }) : null;
      cy.elements().addClass("dim");
      cy.nodes().forEach((n) => void (keep.has(n.id()) && n.removeClass("dim")));
      cy.edges().forEach((e) => {
        const inSet = keep.has(e.source().id()) && keep.has(e.target().id());
        const ok = picked ? e.id() === picked : sel.kind === "project" ? e.source().id() === sel.name || e.target().id() === sel.name : inSet;
        if (!ok) return;
        e.removeClass("dim").addClass("strong");
        if (e.id() === picked) e.addClass("sel");
      });
      if (sel.kind === "project") cy.getElementById(sel.name).addClass("sel");
    });
  }, [map, visible, sel, detail, groups]);

  // Focus follows the selection: to the details heading when something is chosen, back to where it
  // came from when it is cleared.
  useEffect(() => {
    const want = focusPending.current;
    if (!want) return;
    focusPending.current = null;
    if (want === "details") return headingRef.current?.focus();
    const o = origin.current;
    const row = o && o !== "canvas" ? [...document.querySelectorAll<HTMLElement>("[data-sm-key]")].find((r) => r.dataset.smKey === o) : null;
    (row ?? (o === "canvas" ? canvasRef.current?.parentElement : searchRef.current))?.focus();
  }, [sel]);

  function pick(next: Selection, key: string) {
    origin.current = key;
    focusPending.current = "details";
    setSel(next);
  }

  function clear() {
    focusPending.current = "origin";
    setSel(null);
  }

  // Lay the boxes out for the space there is now (the dock can be maximized), then show all of them.
  function fit() {
    const cy = cyRef.current;
    if (!cy || !cy.width() || !cy.height()) return;
    held.current.view = false;
    if (!held.current.nodes) placeNodes(cy);
    cy.fit(undefined, 20);
  }

  function zoom(factor: number) {
    const cy = cyRef.current;
    if (!cy) return;
    held.current.view = true;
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
    const unmapped = s.kind === "project" ? map?.unmapped.find((u) => `var:${u.name}` === s.name) : undefined;
    const rows = detail?.rows ?? [];
    const order = [...new Set(rows.map((r) => r.group))];
    return (
      <>
        <div className="sm-side-head">
          <h2 ref={headingRef} tabIndex={-1}>{title(s)}</h2>
          <button type="button" className="btn" onClick={clear}>
            Back
          </button>
        </div>
        {s.kind === "edge" && s.edgeKind === "manual" && <p className="sm-muted">{note ? `Manual link: ${note}` : "Manual link"}</p>}
        {unmapped && unmappedRow(unmapped)}
        {s.kind === "endpoint" && rows.length === 1 && <p className="sm-muted">No calls to it found in this folder.</p>}
        {rows.length === 0 && s.kind !== "edge" && <p className="sm-muted">Nothing found for this.</p>}
        {order.map((g) => (
          <section key={g} aria-label={g}>
            <h3>{g}</h3>
            <ul className="sm-list">
              {rows
                .filter((r) => r.group === g)
                .map((r, i) => (
                  <li key={i}>
                    <DetailItem row={r} open={open} />
                  </li>
                ))}
            </ul>
          </section>
        ))}
      </>
    );
  }

  const busy = loading || scanning;
  const locked = busy || store.saving || !store.file || !!store.file.error;
  const unmappedRow = (u: Unmapped) => <UnmappedRow key={u.name} item={u} projects={map?.projects ?? []} store={store} disabled={locked} />;
  const callsLost = map ? Object.values(map.unresolvedCalls).reduce((a, b) => a + b, 0) : 0;
  const eventsLost = map ? Object.values(map.unresolvedEvents).reduce((a, b) => a + b, 0) : 0;

  return (
    <main className="main-stage main-stage--single" onKeyDown={(e) => {
        // Only a selection is cleared; the dock and the terminals never see this Escape.
        if (e.key !== "Escape" || !sel) return;
        e.stopPropagation();
        clear();
      }}>
      <section className="pane sm-page" aria-label="Service map">
        <div className="sm-bar">
          <button type="button" className="btn" onClick={() => void chooseFolder()} title={root ?? undefined}>
            {root ? shortPath(root) : "Choose folder"}
          </button>
          <button type="button" className="btn" disabled={!root || busy} onClick={() => void scan()}>
            {scanning || (busy && !map) ? "Scanning…" : "Rescan"}
          </button>
          <button type="button" className="btn" disabled={!root} onClick={() => setMappingOpen(!mappingOpen)}>
            {mappingOpen ? "Back to map" : "Mapping"}
          </button>
          <input
            ref={searchRef}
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
        <MappingAlert store={store} />
        {busy && !map && <p className="sm-muted" role="status">Scanning…</p>}
        {notice && <p className="sm-warn" role="alert">{notice}</p>}

        {root && mappingOpen && <MappingPanel key={root} root={root} map={map} store={store} disabled={locked} />}
        {map && (
          <>
            {/* Hidden, not removed: the graph lives in this element. */}
            <div className="sm-body" hidden={mappingOpen}>
              <div className="sm-canvas-wrap">
                <div
                  className="sm-canvas-focus"
                  tabIndex={-1}
                  role="group"
                  aria-label="Graph of how the projects connect. The list beside it has the same projects and details."
                >
                  <div ref={canvasRef} className="sm-canvas" />
                </div>
                <div className="sm-zoom">
                  <button type="button" className="btn" aria-label="Zoom in" onClick={() => zoom(1.25)}>+</button>
                  <button type="button" className="btn" aria-label="Zoom out" onClick={() => zoom(0.8)}>−</button>
                  <button type="button" className="btn" aria-label="Fit map to view" onClick={fit}>Fit</button>
                </div>
              </div>
              <aside className="sm-side" aria-label="Details">
                {sel ? (
                  details(sel)
                ) : deferredQuery.trim() ? (
                  groups.length === 0 ? (
                    <p className="sm-muted">No matches.</p>
                  ) : (
                    <>
                    {capped && <p className="sm-muted">Showing the first {SEARCH_LIMIT} matches. Type more to narrow them down.</p>}
                    {groups.map((g) => (
                      <section key={g.project} aria-label={g.project}>
                        <h3>{g.project}</h3>
                        <ul className="sm-list">
                          {g.hits.map((h) => (
                            <li key={`${h.kind}${h.index}`}>
                              <button
                                type="button"
                                className="sm-row"
                                data-sm-key={`${h.kind}${h.index}`}
                                onClick={() => pick(selectionOf(h), `${h.kind}${h.index}`)}
                              >
                                <span>{h.label}</span>
                                <span className="sm-loc">{h.loc && h.kind !== "topic" ? `${h.kind}, ${h.loc.file}:${h.loc.line}` : h.kind}</span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      </section>
                    ))}
                    </>
                  )
                ) : (
                  <section aria-label="Projects">
                    <h3>Projects</h3>
                    <ul className="sm-list">
                      {map.projects.map((p) => (
                        <li key={p}>
                          <button type="button" className="sm-row" data-sm-key={`project${p}`} onClick={() => pick({ kind: "project", name: p }, `project${p}`)}>
                            {p}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
              </aside>
            </div>
            {map.unmapped.length > 0 && !mappingOpen && (
              <details className="sm-unmapped">
                <summary>
                  Unmapped ({map.unmapped.length}): base URLs with no known project
                </summary>
                <div className="sm-unmapped-list">{map.unmapped.map(unmappedRow)}</div>
              </details>
            )}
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
