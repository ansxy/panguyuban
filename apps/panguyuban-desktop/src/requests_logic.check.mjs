import assert from "node:assert/strict";
import {
  buildCurlCommand,
  buildVariableMap,
  computeLineDiff,
  createLocalEnvironmentStore,
  extractJsonPaths,
  formatVariableTooltip,
  hasLiteralCredential,
  hasVariableTokens,
  isLikelyJson,
  mergeReloadedTabs,
  prepareOutgoingRequest,
  redactExampleCapture,
  redactOriginalRequest,
  redactText,
  resolveEffectiveAuth,
  resolvePathParams,
  searchWorkspaceTree,
  substituteVars,
  tokenizeJson,
  tokenizeVariables,
} from "./requests_logic.ts";

// 1. Variable precedence (Active Env > Collection > Globals) + single-pass non-recursion + redaction
const activeEnv = {
  id: "env-1",
  name: "Staging",
  color: "amber",
  isProtected: false,
  variables: [
    { key: "host", value: "staging.example.com", enabled: true, secret: false },
    { key: "token", value: "tok_secret_999", enabled: true, secret: true },
    { key: "tricky", value: "{{host}}", enabled: true, secret: false },
    { key: "disabledKey", value: "ignored", enabled: false, secret: false },
  ],
};
const collectionVars = [
  { key: "host", value: "col.example.com", enabled: true },
  { key: "ver", value: "v2", enabled: true },
];
const globals = [
  { key: "ver", value: "v1", enabled: true, secret: false },
  { key: "region", value: "ap-southeast-1", enabled: true, secret: false },
];

const vars = buildVariableMap(activeEnv, collectionVars, globals);
assert.equal(vars.get("host")?.value, "staging.example.com");
assert.equal(vars.get("host")?.source, "env");
assert.equal(vars.get("ver")?.value, "v2");
assert.equal(vars.get("ver")?.source, "collection");
assert.equal(vars.get("region")?.value, "ap-southeast-1");
assert.equal(vars.get("region")?.source, "global");
assert.equal(vars.has("disabledKey"), false);

// Single-pass: {{tricky}} expands to literal "{{host}}", NOT "staging.example.com"
const sub = substituteVars("https://{{host}}/{{ver}}/{{tricky}}/{{missing}}?t={{token}}", vars);
assert.equal(sub.text, "https://staging.example.com/v2/{{host}}/{{missing}}?t=tok_secret_999");
assert.deepEqual(sub.unresolved, ["missing"]);
assert.deepEqual(sub.usedSecrets, ["tok_secret_999"]);

const redactedSub = substituteVars("https://{{host}}?t={{token}}", vars, { redactSecrets: true });
assert.equal(redactedSub.text, "https://staging.example.com?t=•••");

// 2. Path params (:id) without mangling host port :8080
const pathRes = resolvePathParams(
  "https://api.example.com:8080/users/:userId/files/:name",
  [
    { key: "userId", value: "42", enabled: true },
    { key: "name", value: "my report/1", enabled: true },
  ],
  vars
);
assert.equal(pathRes.url, "https://api.example.com:8080/users/42/files/my%20report%2F1");
assert.deepEqual(pathRes.unresolved, []);

// 3. Auth inheritance & literal credential detection
const inherited = resolveEffectiveAuth({ type: "inherit" }, [
  { name: "Nested", auth: { type: "inherit" } },
  { name: "Payments", auth: { type: "bearer", token: "{{token}}" } },
]);
assert.deepEqual(inherited.auth, { type: "bearer", token: "{{token}}" });
assert.equal(inherited.inheritedFrom, "Payments");

assert.equal(hasLiteralCredential({ type: "bearer", token: "sk_live_123" }), true);
assert.equal(hasLiteralCredential({ type: "bearer", token: "{{token}}" }), false);
assert.equal(hasLiteralCredential({ type: "basic", username: "a", password: "pw" }), true);
assert.equal(hasLiteralCredential({ type: "basic", username: "a", password: "{{pw}}" }), false);
assert.equal(hasLiteralCredential({ type: "none" }), false);

// 4. prepareOutgoingRequest (auth + params + pathParams + GraphQL & multipart)
const reqFile = {
  schemaVersion: 1,
  id: "r1",
  name: "GraphQL",
  method: "POST",
  url: "https://{{host}}/{{ver}}/org/:orgId/graphql",
  params: [{ key: "debug", value: "1", enabled: true }],
  pathParams: [{ key: "orgId", value: "acme", enabled: true }],
  headers: [{ key: "X-Region", value: "{{region}}", enabled: true }],
  auth: { type: "inherit" },
  body: { mode: "graphql", query: "query { me }", variables: '{"n":1}' },
  examples: [],
};
const prepared = prepareOutgoingRequest(reqFile, activeEnv, collectionVars, globals, [
  { name: "Payments", auth: { type: "bearer", token: "{{token}}" } },
]);
assert.equal(prepared.url, "https://staging.example.com/v2/org/acme/graphql?debug=1");
assert.ok(prepared.headers.some(([k, v]) => k === "Authorization" && v === "Bearer tok_secret_999"));
assert.ok(prepared.headers.some(([k, v]) => k === "X-Region" && v === "ap-southeast-1"));
assert.ok(prepared.headers.some(([k, v]) => k.toLowerCase() === "content-type" && v === "application/json"));
assert.equal(prepared.bodyPayload.mode, "raw");
assert.deepEqual(JSON.parse(prepared.bodyPayload.text), { query: "query { me }", variables: { n: 1 } });

// 5. buildCurlCommand
const curl = buildCurlCommand({
  method: "POST",
  url: "https://api.example.com/upload",
  headers: [["Authorization", "Bearer abc'def"]],
  bodyPayload: {
    mode: "multipart",
    parts: [
      { kind: "text", name: "tag", value: "v1" },
      { kind: "file", name: "avatar", path: "/tmp/a.png" },
    ],
  },
});
assert.ok(curl.includes("curl -X POST 'https://api.example.com/upload'"));
assert.ok(curl.includes("-H 'Authorization: Bearer abc'\\''def'"));
assert.ok(curl.includes("-F 'tag=v1'"));
assert.ok(curl.includes("-F 'avatar=@/tmp/a.png'"));

// 6. redactExampleCapture
const redacted = redactExampleCapture(
  {
    status: 200,
    statusText: "OK",
    headers: [
      ["Content-Type", "application/json"],
      ["Set-Cookie", "sid=xyz"],
      ["Authorization", "Bearer leak"],
      ["X-Echo", "val=tok_secret_999"],
    ],
    body: '{"echo":"tok_secret_999","ok":true}',
  },
  ["tok_secret_999", "a"] // short 1-char secrets ignored
);
assert.equal(redacted.headers.find((h) => h.key === "Set-Cookie")?.value, "[REDACTED]");
assert.equal(redacted.headers.find((h) => h.key === "Authorization")?.value, "[REDACTED]");
assert.equal(redacted.headers.find((h) => h.key === "X-Echo")?.value, "val=[REDACTED]");
assert.equal(redacted.body, '{"echo":"[REDACTED]","ok":true}');
assert.ok(redacted.redactedCount >= 3);

// 7. Folder-first searchWorkspaceTree
const tree = {
  root: "/tmp/ws",
  collections: [
    {
      id: "c1",
      name: "Core",
      relPath: "core",
      auth: { type: "none" },
      variables: [],
      order: [],
      folders: [
        {
          id: "f-pay",
          name: "Payments",
          relPath: "core/payments",
          auth: { type: "inherit" },
          order: [],
          folders: [],
          requests: [
            {
              id: "r-ref",
              name: "Refund Charge",
              method: "POST",
              url: "{{baseUrl}}/refunds",
              relPath: "core/payments/refund.json",
              folderPath: "Core / Payments",
              exampleCount: 1,
            },
          ],
        },
        {
          id: "f-notes",
          name: "Notes",
          relPath: "core/notes",
          auth: { type: "inherit" },
          order: [],
          folders: [],
          requests: [
            {
              id: "r-note",
              name: "Get Payments Note",
              method: "GET",
              url: "{{baseUrl}}/notes",
              relPath: "core/notes/note.json",
              folderPath: "Core / Notes",
              exampleCount: 0,
            },
          ],
        },
      ],
      requests: [],
    },
  ],
};
const payHits = searchWorkspaceTree(tree, "payments");
assert.equal(payHits[0].kind, "folder");
assert.equal(payHits[0].name, "Payments");
const reqHits = payHits.filter((h) => h.kind === "request");
assert.equal(reqHits[0].summary?.id, "r-ref"); // folder-matched request outranks non-folder request

const multiHits = searchWorkspaceTree(tree, "payments refund");
assert.equal(multiHits.length, 1);
assert.equal(multiHits[0].summary?.id, "r-ref");

// 8. computeLineDiff
const diff = computeLineDiff("a\nb\nc", "a\nx\nc\nd");
assert.deepEqual(diff, [
  { kind: "same", text: "a" },
  { kind: "del", text: "b" },
  { kind: "add", text: "x" },
  { kind: "same", text: "c" },
  { kind: "add", text: "d" },
]);

// 9. extractJsonPaths
const paths = extractJsonPaths('{"data":{"token":"abc","items":[{"id":7}]}}');
assert.ok(paths.some((p) => p.path === "$.data.token" && p.value === "abc"));
assert.ok(paths.some((p) => p.path === "$.data.items[0].id" && p.value === "7"));

// 10. createLocalEnvironmentStore
const mem = new Map();
const envStore = createLocalEnvironmentStore(
  async (k) => mem.get(k) ?? null,
  async (k, v) => {
    mem.set(k, v);
  }
);
assert.equal(envStore.providerName(), "Local storage");
const initialDoc = await envStore.load();
assert.equal(initialDoc.schemaVersion, 1);
assert.deepEqual(initialDoc.environments, []);
await envStore.save({ schemaVersion: 1, activeId: "env-1", globals, environments: [activeEnv] });
const reloadedDoc = await envStore.load();
assert.equal(reloadedDoc.activeId, "env-1");
assert.equal(reloadedDoc.environments[0].name, "Staging");

// Corrupt JSON falls back cleanly
mem.set("requests_envs", "{broken");
const fallbackDoc = await envStore.load();
assert.deepEqual(fallbackDoc.environments, []);

// 11. Multipart strips caller-supplied Content-Type (prevents duplicate header & bad curl)
const mpPrepared = prepareOutgoingRequest(
  {
    ...reqFile,
    headers: [
      { key: "Content-Type", value: "application/json", enabled: true },
      { key: "X-Custom", value: "1", enabled: true },
    ],
    body: { mode: "formdata", rows: [{ key: "a", value: "1", kind: "text", enabled: true }] },
  },
  activeEnv,
  collectionVars,
  globals,
  []
);
assert.equal(mpPrepared.headers.some(([k]) => k.toLowerCase() === "content-type"), false);
assert.equal(mpPrepared.headers.some(([k]) => k === "X-Custom"), true);

// 12. redactText & redactOriginalRequest scrub secrets and sensitive headers
assert.equal(
  redactText("https://api.test/x?key=tok_secret_999&a=1", ["tok_secret_999"]),
  "https://api.test/x?key=[REDACTED]&a=1"
);
const origRedacted = redactOriginalRequest(
  {
    method: "POST",
    url: "https://api.test/u?key=tok_secret_999",
    headers: [
      { key: "Authorization", value: "Bearer raw_leak", enabled: true },
      { key: "X-Api-Key", value: "key_123", enabled: true },
      { key: "Accept", value: "application/json", enabled: true },
    ],
    body: '{"secret":"tok_secret_999"}',
  },
  ["tok_secret_999"]
);
assert.equal(origRedacted.url, "https://api.test/u?key=[REDACTED]");
assert.equal(origRedacted.headers.find((h) => h.key === "Authorization")?.value, "[REDACTED]");
assert.equal(origRedacted.headers.find((h) => h.key === "X-Api-Key")?.value, "[REDACTED]");
assert.equal(origRedacted.headers.find((h) => h.key === "Accept")?.value, "application/json");
assert.equal(origRedacted.body, '{"secret":"[REDACTED]"}');

// 13. mergeReloadedTabs never resurrects deleted tabs and preserves concurrent edits
const liveTabs = [
  { kind: "saved", id: "t-keep", relPath: "col/keep.json", diskHash: "h1", dirty: true, draft: { name: "Edited" } },
];
const diskResults = new Map([
  ["col/deleted.json", { ok: false }],
  ["col/keep.json", { ok: true, hash: "h2", item: { name: "DiskVersion" } }],
]);
const merged = mergeReloadedTabs(liveTabs, diskResults);
assert.equal(merged.length, 1);
assert.equal(merged[0].id, "t-keep");
assert.equal(merged[0].draft.name, "Edited");
assert.equal(merged[0].externalDrift, true);

// 14. tokenizeVariables lossless split, port safety, resolved/unresolved/secret status, and tooltip
const sampleUrl = "https://{{host}}:8080/users/:userId/items/:emptyId?t={{token}}&x={{missing}}";
assert.equal(hasVariableTokens(sampleUrl, true), true);
assert.equal(hasVariableTokens("https://example.com:8080/plain", true), false);
const tokens = tokenizeVariables(sampleUrl, vars, {
  highlightPathParams: true,
  pathParams: [{ key: "userId", value: "42", enabled: true }],
});
assert.equal(tokens.map((t) => t.text).join(""), sampleUrl);
assert.equal(tokens.find((t) => t.name === "host")?.status, "resolved");
assert.equal(tokens.find((t) => t.name === "host")?.source, "env");
assert.equal(tokens.find((t) => t.name === "token")?.secret, true);
assert.equal(tokens.find((t) => t.name === "missing")?.status, "unresolved");
assert.equal(tokens.find((t) => t.kind === "pathParam" && t.name === "userId")?.status, "resolved");
assert.equal(tokens.find((t) => t.kind === "pathParam" && t.name === "emptyId")?.status, "unresolved");
// Port :8080 must NOT be treated as a path param
assert.equal(tokens.some((t) => t.kind === "pathParam" && t.name === "8080"), false);

const tip = formatVariableTooltip(tokens) ?? "";
assert.ok(tip.includes("{{host}} = staging.example.com (env)"));
assert.ok(tip.includes("{{token}} = ••• (secret) (env)"));
assert.ok(tip.includes("{{missing}} — unresolved variable"));
assert.ok(tip.includes(":userId = 42"));
assert.ok(tip.includes(":emptyId — unset path variable"));
assert.equal(tip.includes("tok_secret_999"), false);

// 15. tokenizeJson lossless split, token kinds, escapes, {{var}} preservation, and isLikelyJson
const jsonSample =
  '{\n  "id": 42,\n  "rate": -1.5e+2,\n  "name": "say \\"hi\\"\\\\",\n  "ok": true,\n  "off": false,\n  "empty": null,\n  "tpl": {{limit}},\n  "arr": ["a:b", "c"]\n}';
const jTokens = tokenizeJson(jsonSample);
assert.equal(jTokens.map((t) => t.text).join(""), jsonSample);
assert.equal(jTokens.find((t) => t.text === '"id"')?.kind, "key");
assert.equal(jTokens.find((t) => t.text === "42")?.kind, "number");
assert.equal(jTokens.find((t) => t.text === "-1.5e+2")?.kind, "number");
assert.equal(jTokens.find((t) => t.text === '"say \\"hi\\"\\\\"')?.kind, "string");
assert.equal(jTokens.find((t) => t.text === "true")?.kind, "boolean");
assert.equal(jTokens.find((t) => t.text === "false")?.kind, "boolean");
assert.equal(jTokens.find((t) => t.text === "null")?.kind, "null");
// Unquoted {{limit}} stays intact as plain text so VarTextarea can overlay variable pills
assert.ok(jTokens.some((t) => t.kind === "plain" && t.text.includes("{{limit}}")));
// String containing ':' inside an array is a string value, not a key
assert.equal(jTokens.find((t) => t.text === '"a:b"')?.kind, "string");
// Incomplete JSON mid-edit stays lossless and never miscolors identifiers like trueValue or v1
const partialJson = '{"k": trueValue, "v": v1, "open": "abc';
const pTokens = tokenizeJson(partialJson);
assert.equal(pTokens.map((t) => t.text).join(""), partialJson);
assert.equal(pTokens.some((t) => t.kind === "boolean"), false);
assert.equal(pTokens.some((t) => t.kind === "number"), false);
// isLikelyJson detection
assert.equal(isLikelyJson('{"a": 1}'), true);
assert.equal(isLikelyJson('\uFEFF[1, 2]'), true);
assert.equal(isLikelyJson("<html>hi</html>", "text/html"), false);
assert.equal(isLikelyJson('{"partial": ', "application/json; charset=utf-8"), true);

console.log("requests_logic: ok");
