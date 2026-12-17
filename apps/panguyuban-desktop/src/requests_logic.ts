import type {
  AuthConfig,
  BodyPayload,
  CollectionNode,
  EnvironmentConfig,
  EnvironmentsDoc,
  EnvironmentStore,
  EnvVariable,
  FolderNode,
  KeyValueRow,
  MultipartPart,
  RequestFile,
  RequestSummary,
  WorkspaceTree,
} from "./requests_types.ts";

export interface ResolvedVar {
  value: string;
  secret: boolean;
  source: "env" | "collection" | "global";
}

export type VarMap = Map<string, ResolvedVar>;

export interface SubstitutionResult {
  text: string;
  unresolved: string[];
  usedSecrets: string[];
}

export interface VarToken {
  kind: "text" | "var" | "pathParam";
  text: string;
  name?: string;
  status?: "resolved" | "unresolved";
  secret?: boolean;
  source?: "env" | "collection" | "global";
  value?: string;
}

export type JsonTokenKind = "key" | "string" | "number" | "boolean" | "null" | "punct" | "plain";

export interface JsonToken {
  kind: JsonTokenKind;
  text: string;
}

/** Cap syntax highlighting on huge payloads so 2 MB responses stay instant. */
export const MAX_JSON_HIGHLIGHT_CHARS = 200_000;

/** Heuristic check for whether a body should be rendered with JSON syntax colors. */
export function isLikelyJson(text: string, contentType?: string | null): boolean {
  if (!text || text.length > MAX_JSON_HIGHLIGHT_CHARS) return false;
  if (contentType && /\bjson\b|\+json\b/i.test(contentType)) return true;
  const trimmed = text.replace(/^\uFEFF/, "").trimStart();
  if (!trimmed) return false;
  const first = trimmed[0];
  if (first !== "{" && first !== "[") return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

const JSON_NUM_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const JSON_VAR_RE = /\{\{\s*[\w.-]+\s*\}\}/y;

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[\w$]/.test(ch);
}

/**
 * Lossless JSON lexer for syntax highlighting (concatenated `.text` always equals `input`).
 * Leaves `{{var}}` templates intact as `plain` tokens so callers can overlay variable pills.
 */
export function tokenizeJson(input: string): JsonToken[] {
  if (!input) return [];
  const tokens: JsonToken[] = [];
  const n = input.length;
  let i = 0;

  const push = (kind: JsonTokenKind, text: string) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (kind === "plain" && prev && prev.kind === "plain") {
      prev.text += text;
    } else {
      tokens.push({ kind, text });
    }
  };

  while (i < n) {
    const ch = input[i];

    // Preserve {{var}} templates intact outside strings so VarTextarea can highlight them.
    if (ch === "{" && input[i + 1] === "{") {
      JSON_VAR_RE.lastIndex = i;
      const m = JSON_VAR_RE.exec(input);
      if (m) {
        push("plain", m[0]);
        i += m[0].length;
        continue;
      }
    }

    // Quoted string (classified as object "key" if followed by optional whitespace and ':').
    if (ch === '"') {
      let j = i + 1;
      while (j < n) {
        const c = input[j];
        if (c === "\\") {
          j += j + 1 < n ? 2 : 1;
        } else if (c === '"') {
          j++;
          break;
        } else if (c === "\n" || c === "\r") {
          break;
        } else {
          j++;
        }
      }
      let k = j;
      while (k < n && (input[k] === " " || input[k] === "\t" || input[k] === "\r" || input[k] === "\n")) {
        k++;
      }
      const isKey = j > i + 1 && input[j - 1] === '"' && input[k] === ":";
      push(isKey ? "key" : "string", input.slice(i, j));
      i = j;
      continue;
    }

    // Structural punctuation
    if (ch === "{" || ch === "}" || ch === "[" || ch === "]" || ch === ":" || ch === ",") {
      push("punct", ch);
      i++;
      continue;
    }

    // Numbers (must not start/end inside an identifier)
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      const prevCh = i > 0 ? input[i - 1] : undefined;
      if (!isWordChar(prevCh)) {
        JSON_NUM_RE.lastIndex = i;
        const m = JSON_NUM_RE.exec(input);
        if (m && !isWordChar(input[i + m[0].length])) {
          push("number", m[0]);
          i += m[0].length;
          continue;
        }
      }
    }

    // Booleans and null (whole-word only)
    if ((ch === "t" || ch === "f" || ch === "n") && !isWordChar(i > 0 ? input[i - 1] : undefined)) {
      if (input.startsWith("true", i) && !isWordChar(input[i + 4])) {
        push("boolean", "true");
        i += 4;
        continue;
      }
      if (input.startsWith("false", i) && !isWordChar(input[i + 5])) {
        push("boolean", "false");
        i += 5;
        continue;
      }
      if (input.startsWith("null", i) && !isWordChar(input[i + 4])) {
        push("null", "null");
        i += 4;
        continue;
      }
    }

    // Plain whitespace or unrecognized text
    push("plain", ch);
    i++;
  }

  return tokens;
}

const VAR_TOKEN_RE = /\{\{\s*([\w.-]+)\s*\}\}/g;

/** Fast check for whether an input string contains highlightable `{{var}}` or `:pathParam` tokens. */
export function hasVariableTokens(input: string, highlightPathParams = false): boolean {
  if (!input) return false;
  if (/\{\{\s*[\w.-]+\s*\}\}/.test(input)) return true;
  if (highlightPathParams && extractPathParamNames(input).length > 0) return true;
  return false;
}

/** Splits input into lossless tokens (concatenated `.text` always equals `input`) for inline variable highlighting. */
export function tokenizeVariables(
  input: string,
  vars: VarMap,
  options?: { highlightPathParams?: boolean; pathParams?: KeyValueRow[] }
): VarToken[] {
  if (!input) return [];

  const tokens: VarToken[] = [];
  let lastIdx = 0;
  VAR_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = VAR_TOKEN_RE.exec(input)) !== null) {
    if (match.index > lastIdx) {
      tokens.push({ kind: "text", text: input.slice(lastIdx, match.index) });
    }
    const name = match[1];
    const entry = vars.get(name);
    tokens.push({
      kind: "var",
      text: match[0],
      name,
      status: entry ? "resolved" : "unresolved",
      ...(entry ? { secret: entry.secret, source: entry.source, value: entry.value } : {}),
    });
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < input.length) {
    tokens.push({ kind: "text", text: input.slice(lastIdx) });
  }

  if (!options?.highlightPathParams) return tokens;

  const { prefix, pathPart } = splitAuthorityAndPath(input);
  if (!pathPart) return tokens;
  const pathStart = prefix.length;
  const pathEnd = pathStart + pathPart.length;

  const pathValues = new Map<string, string>();
  for (const row of options.pathParams ?? []) {
    if (row.enabled && row.key.trim() !== "" && row.value !== "") {
      pathValues.set(row.key.trim(), row.value);
    }
  }

  const out: VarToken[] = [];
  let cursor = 0;
  for (const tok of tokens) {
    const tokStart = cursor;
    const tokEnd = cursor + tok.text.length;
    cursor = tokEnd;

    if (tok.kind !== "text" || tokEnd <= pathStart || tokStart >= pathEnd) {
      out.push(tok);
      continue;
    }

    const sliceStart = Math.max(0, pathStart - tokStart);
    const sliceEnd = Math.min(tok.text.length, pathEnd - tokStart);
    const re = /:([A-Za-z_][\w-]*)/g;
    re.lastIndex = sliceStart;
    let pos = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(tok.text)) !== null) {
      if (m.index >= sliceEnd) break;
      const absIdx = tokStart + m.index;
      if (absIdx !== pathStart && input[absIdx - 1] !== "/") continue;
      if (m.index > pos) {
        out.push({ kind: "text", text: tok.text.slice(pos, m.index) });
      }
      const name = m[1];
      const val = pathValues.get(name);
      out.push({
        kind: "pathParam",
        text: m[0],
        name,
        status: val !== undefined ? "resolved" : "unresolved",
        ...(val !== undefined ? { value: val } : {}),
      });
      pos = m.index + m[0].length;
    }
    if (pos < tok.text.length) {
      out.push({ kind: "text", text: tok.text.slice(pos) });
    }
  }
  return out;
}

/** Builds a concise tooltip summarizing resolved/unresolved variables in a field (secrets masked). */
export function formatVariableTooltip(tokens: VarToken[]): string | undefined {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const t of tokens) {
    if (t.kind === "text" || !t.name) continue;
    const key = `${t.kind}:${t.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (t.kind === "var") {
      if (t.status === "resolved") {
        const display = t.secret ? "••• (secret)" : t.value ?? "";
        lines.push(`{{${t.name}}} = ${display} (${t.source})`);
      } else {
        lines.push(`{{${t.name}}} — unresolved variable`);
      }
    } else {
      lines.push(t.status === "resolved" ? `:${t.name} = ${t.value}` : `:${t.name} — unset path variable`);
    }
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

export interface PreparedRequest {
  method: string;
  url: string;
  headers: [string, string][];
  bodyPayload: BodyPayload;
  unresolved: string[];
  usedSecretValues: string[];
}

export interface SearchHit {
  kind: "folder" | "request";
  collectionId: string;
  folderPath: string;
  score: number;
  relPath: string;
  name: string;
  summary?: RequestSummary;
}

export interface DiffLine {
  kind: "same" | "add" | "del";
  text: string;
}

export interface ExtractedJsonPath {
  path: string;
  preview: string;
  value: string;
}

/** Precedence: Active Environment > Collection Variables > Globals. */
export function buildVariableMap(
  activeEnv: EnvironmentConfig | null,
  collectionVars: KeyValueRow[],
  globals: EnvVariable[]
): VarMap {
  const map: VarMap = new Map();
  for (const g of globals) {
    if (g.enabled && g.key.trim() !== "") {
      map.set(g.key.trim(), { value: g.value, secret: g.secret, source: "global" });
    }
  }
  for (const c of collectionVars) {
    if (c.enabled && c.key.trim() !== "") {
      map.set(c.key.trim(), { value: c.value, secret: false, source: "collection" });
    }
  }
  if (activeEnv) {
    for (const v of activeEnv.variables) {
      if (v.enabled && v.key.trim() !== "") {
        map.set(v.key.trim(), { value: v.value, secret: v.secret, source: "env" });
      }
    }
  }
  return map;
}

/** Single-pass `{{var}}` substitution (never recursively expands replacement text). */
export function substituteVars(
  input: string,
  vars: VarMap,
  options?: { redactSecrets?: boolean }
): SubstitutionResult {
  const unresolvedSet = new Set<string>();
  const secretsSet = new Set<string>();
  const redact = options?.redactSecrets === true;

  const text = input.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (whole, key: string) => {
    const entry = vars.get(key);
    if (!entry) {
      unresolvedSet.add(key);
      return whole;
    }
    if (entry.secret && entry.value.length > 0) {
      secretsSet.add(entry.value);
      if (redact) return "•••";
    }
    return entry.value;
  });

  return {
    text,
    unresolved: Array.from(unresolvedSet),
    usedSecrets: Array.from(secretsSet),
  };
}

/** Finds all `:param` tokens in a URL's path portion (ignoring `scheme://host:port`). */
export function extractPathParamNames(url: string): string[] {
  const { pathPart } = splitAuthorityAndPath(url);
  const names: string[] = [];
  const seen = new Set<string>();
  for (const m of pathPart.matchAll(/(?:^|\/):([A-Za-z_][\w-]*)/g)) {
    const name = m[1];
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

function splitAuthorityAndPath(url: string): { prefix: string; pathPart: string; suffix: string } {
  const qOrHash = url.search(/[?#]/);
  const base = qOrHash === -1 ? url : url.slice(0, qOrHash);
  const suffix = qOrHash === -1 ? "" : url.slice(qOrHash);

  const schemeIdx = base.indexOf("://");
  if (schemeIdx !== -1) {
    const slashAfterHost = base.indexOf("/", schemeIdx + 3);
    if (slashAfterHost === -1) return { prefix: base, pathPart: "", suffix };
    return {
      prefix: base.slice(0, slashAfterHost),
      pathPart: base.slice(slashAfterHost),
      suffix,
    };
  }
  const firstSlash = base.indexOf("/");
  if (firstSlash === -1) return { prefix: base, pathPart: "", suffix };
  return {
    prefix: base.slice(0, firstSlash),
    pathPart: base.slice(firstSlash),
    suffix,
  };
}

/** Substitutes `:param` path segments using `pathParams` (with `{{var}}` expansion). */
export function resolvePathParams(
  url: string,
  pathParams: KeyValueRow[] | undefined,
  vars: VarMap,
  options?: { redactSecrets?: boolean }
): { url: string; unresolved: string[] } {
  const { prefix, pathPart, suffix } = splitAuthorityAndPath(url);
  if (!pathPart) return { url, unresolved: [] };

  const lookup = new Map<string, string>();
  const unresolved: string[] = [];
  for (const row of pathParams ?? []) {
    if (!row.enabled || !row.key.trim()) continue;
    const sub = substituteVars(row.value, vars, options);
    unresolved.push(...sub.unresolved);
    lookup.set(row.key.trim(), sub.text);
  }

  const nextPath = pathPart.replace(/(^|\/):([A-Za-z_][\w-]*)/g, (whole, slash: string, key: string) => {
    const val = lookup.get(key);
    if (val === undefined) return whole;
    if (options?.redactSecrets && val === "•••") return `${slash}•••`;
    return `${slash}${encodeURIComponent(val)}`;
  });

  return {
    url: `${prefix}${nextPath}${suffix}`,
    unresolved: Array.from(new Set(unresolved)),
  };
}

/** Walks nearest ancestor folder up to collection root to resolve `auth.type === "inherit"`. */
export function resolveEffectiveAuth(
  requestAuth: AuthConfig,
  ancestors: { name: string; auth: AuthConfig }[]
): { auth: AuthConfig; inheritedFrom: string | null } {
  if (requestAuth.type !== "inherit") {
    return { auth: requestAuth, inheritedFrom: null };
  }
  for (const anc of ancestors) {
    if (anc.auth.type !== "inherit") {
      return { auth: anc.auth, inheritedFrom: anc.name };
    }
  }
  return { auth: { type: "none" }, inheritedFrom: null };
}

function isPlaceholderOnly(val: string): boolean {
  const t = val.trim();
  return t === "" || /^\{\{\s*[\w.-]+\s*\}\}$/.test(t);
}

/** Flags non-empty literal credentials in AuthConfig so users can move them to env vars. */
export function hasLiteralCredential(auth: AuthConfig): boolean {
  switch (auth.type) {
    case "bearer":
      return !isPlaceholderOnly(auth.token);
    case "basic":
      return !isPlaceholderOnly(auth.password);
    case "apikey":
      return !isPlaceholderOnly(auth.value);
    default:
      return false;
  }
}

function base64Utf8(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export function previewResolvedUrl(
  req: RequestFile,
  activeEnv: EnvironmentConfig | null,
  collectionVars: KeyValueRow[],
  globals: EnvVariable[],
  redactSecrets: boolean
): { url: string; unresolved: string[]; hasTemplates: boolean } {
  const vars = buildVariableMap(activeEnv, collectionVars, globals);
  const sub = substituteVars(req.url.trim(), vars, { redactSecrets });
  const pathed = resolvePathParams(sub.text, req.pathParams, vars, { redactSecrets });
  const unresolved = new Set([...sub.unresolved, ...pathed.unresolved]);

  const queryParts: string[] = [];
  for (const p of req.params) {
    if (!p.enabled || !p.key.trim()) continue;
    const k = substituteVars(p.key.trim(), vars, { redactSecrets });
    const v = substituteVars(p.value, vars, { redactSecrets });
    k.unresolved.forEach((u) => unresolved.add(u));
    v.unresolved.forEach((u) => unresolved.add(u));
    queryParts.push(`${encodeURIComponent(k.text)}=${encodeURIComponent(v.text)}`);
  }

  let finalUrl = pathed.url;
  if (queryParts.length > 0) {
    finalUrl = `${finalUrl}${finalUrl.includes("?") ? "&" : "?"}${queryParts.join("&")}`;
  }
  const hasTemplates =
    /\{\{\s*[\w.-]+\s*\}\}/.test(req.url) ||
    extractPathParamNames(req.url).length > 0 ||
    req.params.some((p) => p.enabled && /\{\{\s*[\w.-]+\s*\}\}/.test(p.key + p.value));

  return { url: finalUrl, unresolved: Array.from(unresolved), hasTemplates };
}

/** Resolves variables, path params, query params, auth, headers, and body for Rust `send_http`. */
export function prepareOutgoingRequest(
  req: RequestFile,
  activeEnv: EnvironmentConfig | null,
  collectionVars: KeyValueRow[],
  globals: EnvVariable[],
  ancestors: { name: string; auth: AuthConfig }[]
): PreparedRequest {
  const vars = buildVariableMap(activeEnv, collectionVars, globals);
  const unresolved = new Set<string>();
  const secrets = new Set<string>();

  const sub = (s: string): string => {
    const r = substituteVars(s, vars);
    r.unresolved.forEach((u) => unresolved.add(u));
    r.usedSecrets.forEach((sec) => secrets.add(sec));
    return r.text;
  };

  // Also collect all active secret values so response capture redacts them even if not in template
  if (activeEnv) {
    for (const v of activeEnv.variables) {
      if (v.enabled && v.secret && v.value.length >= 3) secrets.add(v.value);
    }
  }
  for (const g of globals) {
    if (g.enabled && g.secret && g.value.length >= 3) secrets.add(g.value);
  }

  const baseUrl = sub(req.url.trim());
  const pathed = resolvePathParams(baseUrl, req.pathParams, vars);
  pathed.unresolved.forEach((u) => unresolved.add(u));

  const queryPairs: [string, string][] = req.params
    .filter((p) => p.enabled && p.key.trim() !== "")
    .map((p) => [sub(p.key.trim()), sub(p.value)]);

  const headers: [string, string][] = req.headers
    .filter((h) => h.enabled && h.key.trim() !== "")
    .filter((h) => !(req.body.mode === "formdata" && h.key.trim().toLowerCase() === "content-type"))
    .map((h) => [sub(h.key.trim()), sub(h.value)]);

  const hasHeader = (name: string) => headers.some(([k]) => k.toLowerCase() === name.toLowerCase());

  const { auth } = resolveEffectiveAuth(req.auth, ancestors);
  if (auth.type === "bearer") {
    const token = sub(auth.token).trim();
    if (token && !hasHeader("authorization")) {
      headers.push(["Authorization", `Bearer ${token}`]);
    }
  } else if (auth.type === "basic") {
    const user = sub(auth.username);
    const pass = sub(auth.password);
    if ((user || pass) && !hasHeader("authorization")) {
      headers.push(["Authorization", `Basic ${base64Utf8(`${user}:${pass}`)}`]);
    }
  } else if (auth.type === "apikey") {
    const k = sub(auth.key).trim();
    const v = sub(auth.value);
    if (k) {
      if (auth.addTo === "query") {
        queryPairs.push([k, v]);
      } else if (!hasHeader(k)) {
        headers.push([k, v]);
      }
    }
  }

  let url = pathed.url;
  if (queryPairs.length > 0) {
    const qs = queryPairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
    url = `${url}${url.includes("?") ? "&" : "?"}${qs}`;
  }

  let bodyPayload: BodyPayload = { mode: "none" };
  if (req.body.mode === "raw") {
    const text = sub(req.body.raw);
    const ct =
      req.body.language === "json"
        ? "application/json"
        : req.body.language === "xml"
          ? "application/xml"
          : "text/plain";
    if (!hasHeader("content-type")) headers.push(["Content-Type", ct]);
    bodyPayload = { mode: "raw", text };
  } else if (req.body.mode === "urlencoded") {
    const fields: [string, string][] = req.body.rows
      .filter((r) => r.enabled && r.key.trim() !== "")
      .map((r) => [sub(r.key.trim()), sub(r.value)]);
    if (!hasHeader("content-type")) headers.push(["Content-Type", "application/x-www-form-urlencoded"]);
    bodyPayload = { mode: "urlencoded", fields };
  } else if (req.body.mode === "formdata") {
    const parts: MultipartPart[] = req.body.rows
      .filter((r) => r.enabled && r.key.trim() !== "")
      .map((r) =>
        r.kind === "file"
          ? { kind: "file", name: sub(r.key.trim()), path: sub(r.value) }
          : { kind: "text", name: sub(r.key.trim()), value: sub(r.value) }
      );
    bodyPayload = { mode: "multipart", parts };
  } else if (req.body.mode === "graphql") {
    const query = sub(req.body.query);
    const rawVars = sub(req.body.variables).trim();
    let parsedVars: unknown = undefined;
    if (rawVars) {
      try {
        parsedVars = JSON.parse(rawVars);
      } catch {
        parsedVars = rawVars;
      }
    }
    if (!hasHeader("content-type")) headers.push(["Content-Type", "application/json"]);
    bodyPayload = {
      mode: "raw",
      text: JSON.stringify(parsedVars !== undefined ? { query, variables: parsedVars } : { query }),
    };
  }

  return {
    method: req.method.toUpperCase(),
    url,
    headers,
    bodyPayload,
    unresolved: Array.from(unresolved),
    usedSecretValues: Array.from(secrets),
  };
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function buildCurlCommand(prepared: {
  method: string;
  url: string;
  headers: [string, string][];
  bodyPayload: BodyPayload;
}): string {
  const parts: string[] = [`curl -X ${prepared.method.toUpperCase()} ${shellQuote(prepared.url)}`];
  for (const [k, v] of prepared.headers) {
    parts.push(`-H ${shellQuote(`${k}: ${v}`)}`);
  }
  const b = prepared.bodyPayload;
  if (b.mode === "raw" && b.text) {
    parts.push(`--data-raw ${shellQuote(b.text)}`);
  } else if (b.mode === "urlencoded") {
    for (const [k, v] of b.fields) {
      parts.push(`--data-urlencode ${shellQuote(`${k}=${v}`)}`);
    }
  } else if (b.mode === "multipart") {
    for (const p of b.parts) {
      if (p.kind === "file") {
        parts.push(`-F ${shellQuote(`${p.name}=@${p.path}`)}`);
      } else {
        parts.push(`-F ${shellQuote(`${p.name}=${p.value}`)}`);
      }
    }
  }
  return parts.join(" \\\n  ");
}

const SENSITIVE_HEADERS = new Set(["authorization", "set-cookie", "cookie", "x-api-key"]);

export function collectActiveSecrets(
  activeEnv: EnvironmentConfig | null,
  globals: EnvVariable[],
  extraSecrets: string[] = []
): string[] {
  const set = new Set<string>();
  for (const s of extraSecrets) {
    if (s && s.length >= 3) set.add(s);
  }
  if (activeEnv) {
    for (const v of activeEnv.variables) {
      if (v.enabled && v.secret && v.value.length >= 3) set.add(v.value);
    }
  }
  for (const g of globals) {
    if (g.enabled && g.secret && g.value.length >= 3) set.add(g.value);
  }
  return Array.from(set).sort((a, b) => b.length - a.length);
}

export function redactText(text: string, secretValues: string[]): string {
  const activeSecrets = Array.from(new Set(secretValues.filter((s) => s && s.length >= 3))).sort(
    (a, b) => b.length - a.length
  );
  let out = text;
  for (const sec of activeSecrets) {
    if (out.includes(sec)) {
      out = out.split(sec).join("[REDACTED]");
    }
  }
  return out;
}

export function redactOriginalRequest(
  orig: { method: string; url: string; headers: KeyValueRow[]; body?: string },
  secretValues: string[]
): { method: string; url: string; headers: KeyValueRow[]; body?: string } {
  const headers: KeyValueRow[] = orig.headers.map((h) => {
    if (SENSITIVE_HEADERS.has(h.key.trim().toLowerCase())) {
      return { ...h, value: "[REDACTED]" };
    }
    return { ...h, value: redactText(h.value, secretValues) };
  });
  return {
    method: orig.method,
    url: redactText(orig.url, secretValues),
    headers,
    ...(orig.body !== undefined ? { body: redactText(orig.body, secretValues) } : {}),
  };
}

export type DiskReloadEntry<D> = { ok: true; hash: string; item: D } | { ok: false };

/** Merges disk reload reads into current live tabs without resurrecting closed/deleted tabs or overwriting dirty edits. */
export function mergeReloadedTabs<
  T extends { kind: "saved" | "scratch"; relPath?: string; diskHash?: string; dirty: boolean; externalDrift?: boolean; draft: D },
  D,
>(currentTabs: T[], diskResults: Map<string, DiskReloadEntry<D>>): T[] {
  return currentTabs.map((tab) => {
    if (tab.kind !== "saved" || !tab.relPath) return tab;
    const entry = diskResults.get(tab.relPath);
    if (!entry) return tab;
    if (!entry.ok) return { ...tab, externalDrift: true };
    if (entry.hash === tab.diskHash) return { ...tab, externalDrift: false };
    if (!tab.dirty) {
      return { ...tab, draft: entry.item, diskHash: entry.hash, externalDrift: false };
    }
    return { ...tab, externalDrift: true };
  });
}

export function redactExampleCapture(
  response: { status: number; statusText: string; headers: [string, string][]; body: string },
  secretValues: string[]
): { headers: KeyValueRow[]; body: string; redactedCount: number } {
  const activeSecrets = Array.from(new Set(secretValues.filter((s) => s && s.length >= 3))).sort(
    (a, b) => b.length - a.length
  );
  let redactedCount = 0;

  const scrub = (text: string): string => {
    let out = text;
    for (const sec of activeSecrets) {
      if (out.includes(sec)) {
        const pieces = out.split(sec);
        redactedCount += pieces.length - 1;
        out = pieces.join("[REDACTED]");
      }
    }
    return out;
  };

  const headers: KeyValueRow[] = response.headers.map(([key, value]) => {
    if (SENSITIVE_HEADERS.has(key.toLowerCase())) {
      redactedCount += 1;
      return { key, value: "[REDACTED]", enabled: true };
    }
    return { key, value: scrub(value), enabled: true };
  });

  const body = scrub(response.body);
  return { headers, body, redactedCount };
}

/** Folder-first search ranking: matching folders rank highest, followed by requests inside matching folders, then direct request matches. */
export function searchWorkspaceTree(tree: WorkspaceTree, query: string): SearchHit[] {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (terms.length === 0) return [];

  const hits: SearchHit[] = [];

  const scoreFolder = (folderPath: string, name: string): number => {
    const pathLower = folderPath.toLowerCase();
    const nameLower = name.toLowerCase();
    if (!terms.every((t) => pathLower.includes(t))) return 0;
    let score = 200;
    if (terms.length === 1 && nameLower.startsWith(terms[0])) score += 80;
    else if (terms.every((t) => nameLower.includes(t))) score += 40;
    return score;
  };

  const scoreRequest = (summary: RequestSummary): number => {
    const folderLower = summary.folderPath.toLowerCase();
    const nameLower = summary.name.toLowerCase();
    const urlLower = summary.url.toLowerCase();
    const methodLower = summary.method.toLowerCase();
    const combined = `${folderLower} ${nameLower} ${urlLower} ${methodLower}`;
    if (!terms.every((t) => combined.includes(t))) return 0;

    let score = 50;
    const folderMatches = terms.filter((t) => folderLower.includes(t)).length;
    const nameMatches = terms.filter((t) => nameLower.includes(t)).length;
    score += folderMatches * 60;
    score += nameMatches * 35;
    if (folderMatches > 0 && nameMatches > 0) score += 30;
    if (nameLower.startsWith(terms[terms.length - 1])) score += 20;
    return score;
  };

  const walkFolder = (collectionId: string, folder: FolderNode, parentPath: string) => {
    const currentPath = parentPath ? `${parentPath} / ${folder.name}` : folder.name;
    const fScore = scoreFolder(currentPath, folder.name);
    if (fScore > 0) {
      hits.push({
        kind: "folder",
        collectionId,
        folderPath: currentPath,
        score: fScore,
        relPath: folder.relPath,
        name: folder.name,
      });
    }
    for (const req of folder.requests) {
      const rScore = scoreRequest(req);
      if (rScore > 0) {
        hits.push({
          kind: "request",
          collectionId,
          folderPath: req.folderPath,
          score: rScore,
          relPath: req.relPath,
          name: req.name,
          summary: req,
        });
      }
    }
    for (const sub of folder.folders) {
      walkFolder(collectionId, sub, currentPath);
    }
  };

  for (const col of tree.collections) {
    const colScore = scoreFolder(col.name, col.name);
    if (colScore > 0) {
      hits.push({
        kind: "folder",
        collectionId: col.id,
        folderPath: col.name,
        score: colScore,
        relPath: col.relPath,
        name: col.name,
      });
    }
    for (const req of col.requests) {
      const rScore = scoreRequest(req);
      if (rScore > 0) {
        hits.push({
          kind: "request",
          collectionId: col.id,
          folderPath: req.folderPath,
          score: rScore,
          relPath: req.relPath,
          name: req.name,
          summary: req,
        });
      }
    }
    for (const folder of col.folders) {
      walkFolder(col.id, folder, col.name);
    }
  }

  hits.sort((a, b) => b.score - a.score || a.folderPath.localeCompare(b.folderPath) || a.name.localeCompare(b.name));
  return hits;
}

/** Lightweight line diff bounded for safety on large payloads. */
export function computeLineDiff(leftText: string, rightText: string): DiffLine[] {
  const a = leftText === "" ? [] : leftText.split("\n");
  const b = rightText === "" ? [] : rightText.split("\n");

  // Guard against quadratic memory/CPU on multi-thousand-line payloads
  if (a.length * b.length > 400_000) {
    const out: DiffLine[] = [];
    const max = Math.max(a.length, b.length);
    for (let i = 0; i < max; i++) {
      if (i < a.length && i < b.length && a[i] === b[i]) {
        out.push({ kind: "same", text: a[i] });
      } else {
        if (i < a.length) out.push({ kind: "del", text: a[i] });
        if (i < b.length) out.push({ kind: "add", text: b[i] });
      }
    }
    return out;
  }

  const m = a.length;
  const n = b.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ kind: "del", text: a[i] });
      i++;
    } else {
      out.push({ kind: "add", text: b[j] });
      j++;
    }
  }
  while (i < m) out.push({ kind: "del", text: a[i++] });
  while (j < n) out.push({ kind: "add", text: b[j++] });
  return out;
}

/** Extracts scalar leaf JSON paths (e.g. `$.data.token`, `$.items[0].id`) for quick variable capture. */
export function extractJsonPaths(jsonText: string, maxEntries = 80): ExtractedJsonPath[] {
  let root: unknown;
  try {
    root = JSON.parse(jsonText);
  } catch {
    return [];
  }
  const out: ExtractedJsonPath[] = [];
  const walk = (val: unknown, path: string, depth: number) => {
    if (out.length >= maxEntries || depth > 8) return;
    if (val === null || typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      const value = val === null ? "null" : String(val);
      const preview = value.length > 60 ? `${value.slice(0, 60)}…` : value;
      out.push({ path, preview, value });
      return;
    }
    if (Array.isArray(val)) {
      const limit = Math.min(val.length, 10);
      for (let i = 0; i < limit; i++) {
        walk(val[i], `${path}[${i}]`, depth + 1);
      }
      return;
    }
    if (typeof val === "object") {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        const seg = /^[A-Za-z_$][\w$]*$/.test(k) ? `.${k}` : `[${JSON.stringify(k)}]`;
        walk(v, `${path}${seg}`, depth + 1);
      }
    }
  };
  walk(root, "$", 0);
  return out;
}

export function defaultEnvironmentsDoc(): EnvironmentsDoc {
  return {
    schemaVersion: 1,
    activeId: null,
    globals: [],
    environments: [],
  };
}

export const ENVS_APP_DATA_KEY = "requests_envs";

/** Local EnvironmentStore implementation backed by app_data (SQLite / localStorage); Passbolt plugs in via the same interface later. */
export function createLocalEnvironmentStore(
  get: (key: string) => Promise<string | null>,
  set: (key: string, value: string) => Promise<void>
): EnvironmentStore {
  return {
    providerName() {
      return "Local storage";
    },
    async load(): Promise<EnvironmentsDoc> {
      try {
        const raw = await get(ENVS_APP_DATA_KEY);
        if (!raw) return defaultEnvironmentsDoc();
        const parsed = JSON.parse(raw) as Partial<EnvironmentsDoc>;
        return {
          schemaVersion: 1,
          activeId: typeof parsed.activeId === "string" ? parsed.activeId : null,
          globals: Array.isArray(parsed.globals) ? parsed.globals : [],
          environments: Array.isArray(parsed.environments) ? parsed.environments : [],
        };
      } catch {
        return defaultEnvironmentsDoc();
      }
    },
    async save(doc: EnvironmentsDoc): Promise<void> {
      await set(ENVS_APP_DATA_KEY, JSON.stringify(doc));
    },
  };
}

/** Finds a request's ancestor auth chain (nearest folder → collection root) and its owning collection. */
export function findRequestContext(
  tree: WorkspaceTree,
  relPath: string
): { collection: CollectionNode | null; ancestors: { name: string; auth: AuthConfig }[] } {
  const walkFolder = (
    folder: FolderNode,
    chain: { name: string; auth: AuthConfig }[]
  ): { name: string; auth: AuthConfig }[] | null => {
    const nextChain = [{ name: folder.name, auth: folder.auth }, ...chain];
    if (folder.requests.some((r) => r.relPath === relPath)) return nextChain;
    for (const sub of folder.folders) {
      const found = walkFolder(sub, nextChain);
      if (found) return found;
    }
    return null;
  };

  for (const col of tree.collections) {
    const colChain = [{ name: col.name, auth: col.auth }];
    if (col.requests.some((r) => r.relPath === relPath)) {
      return { collection: col, ancestors: colChain };
    }
    for (const folder of col.folders) {
      const found = walkFolder(folder, colChain);
      if (found) return { collection: col, ancestors: found };
    }
  }
  return { collection: null, ancestors: [] };
}
