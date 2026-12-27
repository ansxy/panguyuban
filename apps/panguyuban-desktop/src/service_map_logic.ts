// Types mirror src-tauri/src/service_map.rs (camelCase over the wire).
export type Loc = { project: string; file: string; line: number; function: string | null };
export type Endpoint = { method: string; path: string; loc: Loc };
export type RawCall = { method: string; path: string; target: string; loc: Loc };
export type MapEvent = { kind: "publish" | "subscribe"; topic: string; loc: Loc };
export type MapFunction = { name: string; loc: Loc };
export type Call = { method: string; path: string; to: string; endpoints: number[]; loc: Loc };
export type Edge = { from: string; to: string; kind: "http" | "event" | "manual"; count: number; note: string | null };
export type Unmapped = { name: string; calls: number; projects: string[] };
export type ServiceMap = {
  root: string;
  scannedAt: number;
  projects: string[];
  endpoints: Endpoint[];
  calls: Call[];
  events: MapEvent[];
  functions: MapFunction[];
  edges: Edge[];
  unmapped: Unmapped[];
  unresolvedCalls: Record<string, number>;
  unresolvedEvents: Record<string, number>;
  skippedFiles: number;
  patternErrors: string[];
  mappingError: string | null;
};

export type PatternKind = "prefix" | "endpoint" | "target" | "call" | "publish" | "subscribe";
export type PatternRule = { kind: PatternKind; match: string; lang?: "ts" | "go" | "python"; method?: string | null };
export type Mapping = {
  names: Record<string, string>;
  patterns: PatternRule[];
  links: { from: string; to: string; note?: string | null }[];
  ignore: string[];
  [extra: string]: unknown;
};
export type MappingFile = { mapping: Mapping; hash: string | null; error: string | null };
export type PatternTest = {
  count: number;
  samples: { project: string; file: string; line: number; text: string }[];
};

export type HitKind = "project" | "endpoint" | "topic" | "function";
export type Hit = { kind: HitKind; label: string; index: number; loc: Loc | null };
export type Selection =
  | { kind: "project"; name: string }
  | { kind: "edge"; from: string; to: string; edgeKind: Edge["kind"] }
  | { kind: "endpoint" | "function"; index: number }
  | { kind: "topic"; topic: string };
/** `loc` is null for a manual link: there is no code to open. */
export type DetailRow = { group: string; label: string; loc: Loc | null };

/** Graph ids are a project name, `external:<label>` or `var:<VARIABLE>`; people see the name. */
export const nodeLabel = (id: string) => id.replace(/^(external|var):/, "");

const isParam = (seg: string) => seg.startsWith(":") || seg.startsWith("{");
const segs = (p: string) => p.split("/").filter(Boolean);

// The endpoint path must be the ending of the URL path; a param takes any segment and
// at least one literal must agree, so `/:id` alone matches nothing.
function pathMatches(endpoint: string, url: string[]): boolean {
  const es = segs(endpoint);
  if (!endpoint.startsWith("/") || es.length === 0 || es.length > url.length) return false;
  const tail = url.slice(url.length - es.length);
  let literal = 0;
  for (let i = 0; i < es.length; i++) {
    if (isParam(es[i])) continue;
    if (es[i] !== tail[i]) return false;
    literal++;
  }
  return literal > 0;
}

export const SEARCH_LIMIT = 200;

export function searchMap(map: ServiceMap, query: string): { project: string; hits: Hit[] }[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const words = q.split(/\s+/);
  // `/v1/orders/5`, also as copied from a log: `GET https://api.example.com/v1/orders/5?x=1`.
  const pasted = q.match(/^(?:(get|post|put|patch|delete)\s+)?(?:https?:\/\/[^/\s]+)?(\/[^\s?#]*)\S*$/);
  const url = pasted ? segs(pasted[2]) : null;
  // 0 exact, 1 prefix, 2 anywhere; null no match. `names` are the forms an exact or prefix hit may use.
  const score = (text: string, names: string[], urlPath?: string, method = ""): number | null => {
    const t = text.toLowerCase();
    const plain = words.every((w) => t.includes(w));
    const sameMethod = !pasted?.[1] || !method || method.toLowerCase() === pasted[1];
    const byUrl = url !== null && urlPath !== undefined && sameMethod && pathMatches(urlPath.toLowerCase(), url);
    if (!plain && !byUrl) return null;
    const n = names.map((x) => x.toLowerCase());
    if (n.includes(q)) return 0;
    return n.some((x) => x.startsWith(q)) ? 1 : 2;
  };
  const found: { project: string; score: number; hit: Hit }[] = [];
  const add = (project: string, s: number | null, hit: Hit) => s !== null && found.push({ project, score: s, hit });
  map.projects.forEach((p, i) => add(p, score(p, [p]), { kind: "project", label: p, index: i, loc: null }));
  map.endpoints.forEach((e, i) => {
    const label = `${e.method} ${e.path}`.trim();
    add(e.loc.project, score(label, [label, e.path], e.path, e.method), { kind: "endpoint", label, index: i, loc: e.loc });
  });
  const seen = new Set<string>();
  map.events.forEach((e, i) => {
    const key = `${e.loc.project}\0${e.topic}`;
    if (seen.has(key)) return;
    seen.add(key);
    add(e.loc.project, score(e.topic, [e.topic, e.topic.split(".").pop() ?? ""]), {
      kind: "topic",
      label: e.topic,
      index: i,
      loc: e.loc,
    });
  });
  map.functions.forEach((f, i) =>
    add(f.loc.project, score(f.name, [f.name]), { kind: "function", label: f.name, index: i, loc: f.loc }),
  );
  // Array sort is stable, so equal scores keep scan order.
  found.sort((a, b) => a.score - b.score);
  const groups = new Map<string, Hit[]>();
  for (const f of found.slice(0, SEARCH_LIMIT)) {
    if (!groups.has(f.project)) groups.set(f.project, []);
    groups.get(f.project)!.push(f.hit);
  }
  return [...groups].map(([project, hits]) => ({ project, hits }));
}

export function visibleEdges(map: ServiceMap, show: { http: boolean; events: boolean }): Edge[] {
  return map.edges.filter((e) => (e.kind === "event" ? show.events : show.http));
}

const callLabel = (c: { method: string; path: string }) => `${c.method} ${c.path}`.trim();

export function related(map: ServiceMap, sel: Selection): { projects: string[]; rows: DetailRow[] } {
  const rows: DetailRow[] = [];
  const projects = new Set<string>();
  const eventRows = (events: MapEvent[]) =>
    events.forEach((e) =>
      rows.push({ group: e.kind === "publish" ? "Publishes" : "Subscribes", label: e.topic, loc: e.loc }),
    );
  if (sel.kind === "project") {
    // A project, or an outside system (`external:` or `var:`), which only has callers and links.
    const { name } = sel;
    projects.add(name);
    map.edges.forEach((e) => {
      if (e.from === name) projects.add(e.to);
      if (e.to === name) projects.add(e.from);
    });
    map.endpoints
      .filter((e) => e.loc.project === name)
      .forEach((e) => rows.push({ group: "Endpoints", label: callLabel(e), loc: e.loc }));
    map.calls
      .filter((c) => c.loc.project === name)
      .forEach((c) => rows.push({ group: "Calls", label: `${callLabel(c)} → ${nodeLabel(c.to)}`, loc: c.loc }));
    map.calls
      .filter((c) => c.to === name && c.loc.project !== name)
      .forEach((c) => {
        projects.add(c.loc.project);
        rows.push({ group: "Called by", label: `${c.loc.project}: ${callLabel(c)}`, loc: c.loc });
      });
    const others = (kind: MapEvent["kind"], topic: string) =>
      [...new Set(map.events.filter((e) => e.kind === kind && e.topic === topic && e.loc.project !== name).map((e) => e.loc.project))].join(", ");
    map.events
      .filter((e) => e.loc.project === name)
      .forEach((e) => {
        const publish = e.kind === "publish";
        const other = others(publish ? "subscribe" : "publish", e.topic);
        rows.push({
          group: publish ? "Publishes" : "Subscribes",
          label: !other ? e.topic : publish ? `${e.topic} → ${other}` : `${e.topic}, from ${other}`,
          loc: e.loc,
        });
      });
    map.edges
      .filter((e) => e.kind === "manual" && (e.from === name || e.to === name))
      .forEach((e) => rows.push({ group: "Manual links", label: `${nodeLabel(e.from)} → ${nodeLabel(e.to)}${e.note ? `: ${e.note}` : ""}`, loc: null }));
  } else if (sel.kind === "edge") {
    projects.add(sel.from).add(sel.to);
    if (sel.edgeKind === "http")
      map.calls
        .filter((c) => c.loc.project === sel.from && c.to === sel.to)
        .forEach((c) => rows.push({ group: "Calls", label: callLabel(c), loc: c.loc }));
    const subs = new Set(
      map.events.filter((e) => e.kind === "subscribe" && e.loc.project === sel.to).map((e) => e.topic),
    );
    if (sel.edgeKind === "event")
      map.events
        .filter((e) => e.kind === "publish" && e.loc.project === sel.from && subs.has(e.topic))
        .forEach((e) => rows.push({ group: "Topics", label: e.topic, loc: e.loc }));
  } else if (sel.kind === "endpoint") {
    const ep = map.endpoints[sel.index];
    if (ep) {
      projects.add(ep.loc.project);
      rows.push({ group: "Defined in", label: callLabel(ep), loc: ep.loc });
      map.calls
        .filter((c) => c.endpoints.includes(sel.index))
        .forEach((c) => {
          projects.add(c.loc.project);
          rows.push({ group: "Called by", label: c.loc.function ?? callLabel(c), loc: c.loc });
        });
    }
  } else if (sel.kind === "function") {
    const fn = map.functions[sel.index];
    if (fn) {
      projects.add(fn.loc.project);
      rows.push({ group: "Defined in", label: fn.name, loc: fn.loc });
      const inside = (l: Loc) => l.project === fn.loc.project && l.file === fn.loc.file && l.function === fn.name;
      map.calls
        .filter((c) => inside(c.loc))
        .forEach((c) => {
          if (map.projects.includes(c.to)) projects.add(c.to);
          rows.push({ group: "Calls", label: callLabel(c), loc: c.loc });
        });
      eventRows(map.events.filter((e) => inside(e.loc)));
    }
  } else if (sel.kind === "topic") {
    map.events
      .filter((e) => e.topic === sel.topic)
      .forEach((e) => {
        projects.add(e.loc.project);
        rows.push({ group: e.kind === "publish" ? "Publishes" : "Subscribes", label: e.loc.function ?? e.loc.file, loc: e.loc });
      });
  }
  return { projects: [...projects], rows };
}

type Box = { x: number; y: number; w: number; h: number };

/**
 * Stretch box centres over the canvas (minus a margin), then push overlapping boxes apart.
 * Same input, same output. Each box counts as w+14 by h+16 so names keep some air.
 */
export function spread(boxes: Box[], width: number, height: number, margin = 40): { x: number; y: number }[] {
  if (boxes.length === 0) return [];
  const lo = (k: "x" | "y") => Math.min(...boxes.map((b) => b[k]));
  const hi = (k: "x" | "y") => Math.max(...boxes.map((b) => b[k]));
  const fit = (v: number, k: "x" | "y", size: number) => {
    const span = hi(k) - lo(k);
    const room = Math.max(0, size - 2 * margin);
    return span === 0 ? size / 2 : margin + ((v - lo(k)) / span) * room;
  };
  // A golden-angle offset per box, so boxes stacked on one point leave in different directions.
  const p = boxes.map((b, i) => ({
    x: fit(b.x, "x", width) + Math.cos(i * 2.4) * Math.sqrt(i) * 30,
    y: fit(b.y, "y", height) + Math.sin(i * 2.4) * Math.sqrt(i) * 30,
  }));
  for (let pass = 0; pass < 400; pass++) {
    let moved = false;
    for (let i = 0; i < p.length; i++) {
      for (let j = i + 1; j < p.length; j++) {
        const W = (boxes[i].w + boxes[j].w) / 2 + 14;
        const H = (boxes[i].h + boxes[j].h) / 2 + 16;
        const dx = p[j].x - p[i].x;
        const dy = p[j].y - p[i].y;
        const ox = W - Math.abs(dx);
        const oy = H - Math.abs(dy);
        if (ox <= 1e-6 || oy <= 1e-6) continue;
        // Identical centres have no direction, so the later box goes right or down.
        if (ox <= oy) {
          const s = (dx < 0 ? -1 : 1) * (ox / 2 + 1e-3);
          p[i].x -= s;
          p[j].x += s;
        } else {
          const s = (dy < 0 ? -1 : 1) * (oy / 2 + 1e-3);
          p[i].y -= s;
          p[j].y += s;
        }
        moved = true;
      }
    }
    if (!moved) break;
  }
  return p;
}

/** Names and links are applied to what was already read; patterns and ignored folders change what is read. */
export function needsRescan(before: Mapping, after: Mapping): boolean {
  const key = (m: Mapping) => JSON.stringify([m.patterns, m.ignore]);
  return key(before) !== key(after);
}

/** A first guess at a label for a base-URL variable: `PAYMENTS_BASE_URL` gives `Payments`. */
export function externalName(variable: string): string {
  const words = variable
    .replace(/^(NEXT_PUBLIC|VITE|REACT_APP|PUBLIC)_/, "")
    .replace(/(_(URL|HOST|ENDPOINT|BASE|API))+$/, "")
    .toLowerCase()
    .replaceAll("_", " ")
    .trim();
  return !words || words === "api" ? variable : words[0].toUpperCase() + words.slice(1);
}
