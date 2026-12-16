/**
 * Parses Postman v2.1 (and v2.0) collections and environments into Panguyuban's
 * git-backed folder/request tree and local EnvironmentConfig format.
 */
import type {
  AuthConfig,
  BodyConfig,
  CollectionMeta,
  EnvironmentConfig,
  EnvVariable,
  FolderMeta,
  FormDataRow,
  ImportedCollectionPayload,
  ImportedFolderPayload,
  ImportedRequestPayload,
  KeyValueRow,
  PreservedScripts,
  RequestFile,
  SavedExample,
} from "./requests_types.ts";

export interface Row {
  key: string;
  value: string;
  enabled: boolean;
}

export interface ImportedRequest {
  name: string;
  method: string;
  url: string;
  params: Row[];
  headers: Row[];
  contentType: string;
  body: string;
}

interface PmPair {
  key?: string;
  value?: unknown;
  enabled?: boolean;
  disabled?: boolean;
  description?: unknown;
  type?: string;
  src?: unknown;
}

interface PmAuth {
  type?: string;
  bearer?: PmPair[] | Record<string, unknown>;
  basic?: PmPair[] | Record<string, unknown>;
  apikey?: PmPair[] | Record<string, unknown>;
}

interface PmEvent {
  listen?: string;
  script?: { exec?: string[] | string };
}

interface PmUrlObj {
  raw?: string;
  query?: PmPair[];
  variable?: PmPair[];
}

interface PmBody {
  mode?: string;
  raw?: string;
  urlencoded?: PmPair[];
  formdata?: PmPair[];
  graphql?: { query?: string; variables?: string };
  options?: { raw?: { language?: string } };
}

interface PmRequest {
  method?: string;
  description?: unknown;
  auth?: PmAuth | null;
  url?: string | PmUrlObj;
  header?: PmPair[];
  body?: PmBody;
}

interface PmResponse {
  name?: string;
  status?: string;
  code?: number;
  header?: PmPair[] | null;
  body?: string | null;
  originalRequest?: PmRequest | string;
}

interface PmItem {
  name?: string;
  description?: unknown;
  auth?: PmAuth | null;
  event?: PmEvent[];
  item?: PmItem[];
  request?: PmRequest | string;
  response?: PmResponse[];
}

interface PmCollection {
  info?: { name?: string; description?: unknown };
  auth?: PmAuth | null;
  variable?: PmPair[];
  event?: PmEvent[];
  item?: PmItem[];
}

export function slugify(name: string): string {
  let out = "";
  let prevDash = false;
  for (const ch of name) {
    if (/[A-Za-z0-9]/.test(ch)) {
      out += ch.toLowerCase();
      prevDash = false;
    } else if (!prevDash && out.length > 0) {
      out += "-";
      prevDash = true;
    }
    if (out.length >= 64) break;
  }
  const trimmed = out.replace(/^-+|-+$/g, "");
  return trimmed || "untitled";
}

function readText(val: unknown): string | undefined {
  if (typeof val === "string") return val || undefined;
  if (val && typeof val === "object" && "content" in val && typeof (val as { content?: unknown }).content === "string") {
    return (val as { content: string }).content || undefined;
  }
  return undefined;
}

function authField(section: PmPair[] | Record<string, unknown> | undefined, key: string): string {
  if (!section) return "";
  if (Array.isArray(section)) {
    const found = section.find((p) => p.key === key);
    return found?.value !== undefined && found?.value !== null ? String(found.value) : "";
  }
  const v = section[key];
  return v !== undefined && v !== null ? String(v) : "";
}

function parseAuth(auth: PmAuth | null | undefined, defaultType: "inherit" | "none"): AuthConfig {
  if (!auth || !auth.type) return { type: defaultType };
  switch (auth.type.toLowerCase()) {
    case "noauth":
      return { type: "none" };
    case "bearer":
      return { type: "bearer", token: authField(auth.bearer, "token") };
    case "basic":
      return {
        type: "basic",
        username: authField(auth.basic, "username"),
        password: authField(auth.basic, "password"),
      };
    case "apikey": {
      const addTo = authField(auth.apikey, "in").toLowerCase() === "query" ? "query" : "header";
      return {
        type: "apikey",
        key: authField(auth.apikey, "key"),
        value: authField(auth.apikey, "value"),
        addTo,
      };
    }
    default:
      return { type: defaultType };
  }
}

function parseScripts(events: PmEvent[] | undefined): PreservedScripts | undefined {
  if (!Array.isArray(events) || events.length === 0) return undefined;
  const out: PreservedScripts = {};
  for (const ev of events) {
    const exec = ev.script?.exec;
    const lines = Array.isArray(exec) ? exec : typeof exec === "string" ? exec.split("\n") : [];
    const cleaned = lines.filter((l) => typeof l === "string");
    if (cleaned.length === 0 || cleaned.every((l) => l.trim() === "")) continue;
    if (ev.listen === "prerequest") out.prerequest = cleaned;
    if (ev.listen === "test") out.test = cleaned;
  }
  return out.prerequest || out.test ? out : undefined;
}

function parseKvRows(pairs: PmPair[] | undefined): KeyValueRow[] {
  if (!Array.isArray(pairs)) return [];
  const out: KeyValueRow[] = [];
  for (const p of pairs) {
    if (!p || !p.key) continue;
    const row: KeyValueRow = {
      key: String(p.key),
      value: p.value !== undefined && p.value !== null ? String(p.value) : "",
      enabled: !p.disabled,
    };
    const desc = readText(p.description);
    if (desc) row.description = desc;
    out.push(row);
  }
  return out;
}

function parseFormDataRows(pairs: PmPair[] | undefined): FormDataRow[] {
  if (!Array.isArray(pairs)) return [];
  const out: FormDataRow[] = [];
  for (const p of pairs) {
    if (!p || !p.key) continue;
    const isFile = p.type === "file";
    const srcVal = Array.isArray(p.src) ? String(p.src[0] ?? "") : typeof p.src === "string" ? p.src : "";
    const row: FormDataRow = {
      key: String(p.key),
      value: isFile ? srcVal : p.value !== undefined && p.value !== null ? String(p.value) : "",
      kind: isFile ? "file" : "text",
      enabled: !p.disabled,
    };
    const desc = readText(p.description);
    if (desc) row.description = desc;
    out.push(row);
  }
  return out;
}

function stripQuerySuffix(rawUrl: string): string {
  const qIdx = rawUrl.indexOf("?");
  if (qIdx === -1) return rawUrl;
  const hashIdx = rawUrl.indexOf("#", qIdx);
  return hashIdx === -1 ? rawUrl.slice(0, qIdx) : rawUrl.slice(0, qIdx) + rawUrl.slice(hashIdx);
}

function parseBody(body: PmBody | undefined): BodyConfig {
  if (!body || !body.mode) return { mode: "none" };
  switch (body.mode) {
    case "raw": {
      const langRaw = body.options?.raw?.language?.toLowerCase() ?? "text";
      const language: "json" | "xml" | "text" = langRaw === "json" ? "json" : langRaw === "xml" ? "xml" : "text";
      return { mode: "raw", language, raw: body.raw ?? "" };
    }
    case "urlencoded":
      return { mode: "urlencoded", rows: parseKvRows(body.urlencoded) };
    case "formdata":
      return { mode: "formdata", rows: parseFormDataRows(body.formdata) };
    case "graphql":
      return {
        mode: "graphql",
        query: body.graphql?.query ?? "",
        variables: body.graphql?.variables ?? "",
      };
    default:
      return { mode: "none" };
  }
}

function parseExamples(responses: PmResponse[] | undefined): SavedExample[] {
  if (!Array.isArray(responses)) return [];
  return responses.map((res, idx) => {
    const example: SavedExample = {
      id: crypto.randomUUID(),
      name: res.name?.trim() || `Example ${idx + 1}`,
      status: typeof res.code === "number" ? res.code : 200,
      statusText: res.status ?? "",
      headers: parseKvRows(res.header ?? undefined),
      body: res.body ?? "",
    };
    if (res.originalRequest) {
      const orig: PmRequest =
        typeof res.originalRequest === "string" ? { url: res.originalRequest } : res.originalRequest;
      const origUrl = typeof orig.url === "string" ? orig.url : (orig.url?.raw ?? "");
      const origBody = orig.body?.mode === "raw" ? orig.body.raw : undefined;
      example.originalRequest = {
        method: (orig.method ?? "GET").toUpperCase(),
        url: origUrl,
        headers: parseKvRows(orig.header),
        ...(origBody !== undefined ? { body: origBody } : {}),
      };
    }
    return example;
  });
}

function parseRequestItem(item: PmItem): ImportedRequestPayload {
  const req: PmRequest = typeof item.request === "string" ? { url: item.request } : (item.request ?? {});
  const name = item.name?.trim() || "Untitled Request";

  let rawUrl = "";
  let params: KeyValueRow[] = [];
  let pathParams: KeyValueRow[] = [];

  if (typeof req.url === "string") {
    rawUrl = req.url;
  } else if (req.url) {
    rawUrl = req.url.raw ?? "";
    if (Array.isArray(req.url.query) && req.url.query.length > 0) {
      params = parseKvRows(req.url.query);
      rawUrl = stripQuerySuffix(rawUrl);
    }
    if (Array.isArray(req.url.variable) && req.url.variable.length > 0) {
      pathParams = parseKvRows(req.url.variable);
    }
  }

  const file: RequestFile = {
    schemaVersion: 1,
    id: crypto.randomUUID(),
    name,
    method: (req.method ?? "GET").toUpperCase(),
    url: rawUrl,
    params,
    headers: parseKvRows(req.header),
    auth: parseAuth(req.auth, "inherit"),
    body: parseBody(req.body),
    examples: parseExamples(item.response),
  };

  const desc = readText(req.description) ?? readText(item.description);
  if (desc) file.description = desc;
  if (pathParams.length > 0) file.pathParams = pathParams;
  const scripts = parseScripts(item.event);
  if (scripts) file.scripts = scripts;

  return { slug: slugify(name), item: file };
}

function walkItems(items: PmItem[]): {
  folders: ImportedFolderPayload[];
  requests: ImportedRequestPayload[];
  order: string[];
} {
  const folders: ImportedFolderPayload[] = [];
  const requests: ImportedRequestPayload[] = [];
  const order: string[] = [];

  for (const item of items) {
    if (Array.isArray(item.item)) {
      const sub = walkItems(item.item);
      const id = crypto.randomUUID();
      const name = item.name?.trim() || "Untitled Folder";
      const meta: FolderMeta = {
        schemaVersion: 1,
        id,
        name,
        auth: parseAuth(item.auth, "inherit"),
        order: sub.order,
      };
      const desc = readText(item.description);
      if (desc) meta.description = desc;
      const scripts = parseScripts(item.event);
      if (scripts) meta.scripts = scripts;

      folders.push({
        slug: slugify(name),
        meta,
        folders: sub.folders,
        requests: sub.requests,
      });
      order.push(id);
    } else if (item.request) {
      const parsed = parseRequestItem(item);
      requests.push(parsed);
      order.push(parsed.item.id);
    }
  }

  return { folders, requests, order };
}

/** Parses a Postman Collection v2.1/v2.0 JSON into a nested git-folder payload. */
export function parsePostmanCollection(text: string): ImportedCollectionPayload {
  const json = JSON.parse(text) as PmCollection;
  if (!json || !Array.isArray(json.item)) {
    throw new Error("Not a Postman collection: no item list");
  }

  const name = json.info?.name?.trim() || "Imported Collection";
  const walked = walkItems(json.item);
  const meta: CollectionMeta = {
    schemaVersion: 1,
    id: crypto.randomUUID(),
    name,
    auth: parseAuth(json.auth, "none"),
    variables: parseKvRows(json.variable),
    order: walked.order,
  };
  const desc = readText(json.info?.description);
  if (desc) meta.description = desc;
  const scripts = parseScripts(json.event);
  if (scripts) meta.scripts = scripts;

  return {
    meta,
    folders: walked.folders,
    requests: walked.requests,
  };
}

const PROD_NAME_RE = /\b(prod|production|live)\b/i;

/** Parses a Postman Environment (.postman_environment.json) into a local EnvironmentConfig. */
export function parsePostmanEnvironment(text: string): EnvironmentConfig {
  const json = JSON.parse(text) as { name?: string; values?: PmPair[] };
  if (!json || typeof json.name !== "string" || !Array.isArray(json.values)) {
    throw new Error("Not a Postman environment: expected 'name' and 'values' list");
  }
  const name = json.name.trim() || "Imported Environment";
  const isProd = PROD_NAME_RE.test(name);
  const variables: EnvVariable[] = json.values
    .filter((v) => v && typeof v.key === "string" && v.key.trim() !== "")
    .map((v) => ({
      key: String(v.key),
      value: v.value !== undefined && v.value !== null ? String(v.value) : "",
      enabled: v.enabled !== false && !v.disabled,
      secret: v.type === "secret",
    }));

  return {
    id: crypto.randomUUID(),
    name,
    color: isProd ? "red" : "none",
    isProtected: isProd,
    variables,
  };
}

/** Legacy flat parser kept temporarily until Requests.tsx transitions in Task 7. */
export function parseCollection(text: string): ImportedRequest[] {
  const col = parsePostmanCollection(text);
  const out: ImportedRequest[] = [];
  const flatten = (folders: ImportedFolderPayload[], requests: ImportedRequestPayload[], prefix: string) => {
    for (const r of requests) {
      const body = r.item.body;
      out.push({
        name: `${prefix}${r.item.name}`,
        method: r.item.method,
        url: r.item.url,
        params: r.item.params.map((p) => ({ key: p.key, value: p.value, enabled: p.enabled })),
        headers: r.item.headers.map((h) => ({ key: h.key, value: h.value, enabled: h.enabled })),
        contentType:
          body.mode === "raw"
            ? body.language === "json"
              ? "application/json"
              : body.language === "xml"
                ? "application/xml"
                : "text/plain"
            : body.mode === "urlencoded"
              ? "application/x-www-form-urlencoded"
              : "none",
        body: body.mode === "raw" ? body.raw : "",
      });
    }
    for (const f of folders) {
      flatten(f.folders, f.requests, `${prefix}${f.meta.name} / `);
    }
  };
  flatten(col.folders, col.requests, "");
  return out;
}
