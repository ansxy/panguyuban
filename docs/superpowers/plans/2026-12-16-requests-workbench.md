# Requests Workbench Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Upgrade Panguyuban's Requests view into a fast, low-RAM, git-backed HTTP workbench with nested collections/folders, full Postman v2.1 collection & environment import (including saved response examples), folder-first search, secure local environments (with a Passbolt-ready seam), and Rust HTTP upgrades.

**Architecture:** Rust (`src-tauri`) owns all disk I/O for the git-backed workspace folder (`requests_store.rs` using one deterministic JSON file per request) and HTTP execution (`http.rs` with multipart, compression, and in-flight cancellation). Pure TypeScript modules (`postman.ts`, `requests_logic.ts`) handle Postman v2.1 parsing, variable/path/auth resolution, secret redaction, folder-first search, cURL export, and line diffing, covered by fast Node `.check.mjs` tests. React components (`Requests.tsx`, `RequestsSidebar.tsx`, `RequestsEnvsModal.tsx`, `RequestsResponse.tsx`) render the three-zone workbench using existing Panguyuban tokens and minimal DOM nodes.

**Tech Stack:** Rust (`tauri` 2, `reqwest` 0.12, `tokio`, `serde`/`serde_json`), React 18, TypeScript 5.6, Vite 5, Node `assert/strict` (`.check.mjs`).

**Spec:** [docs/superpowers/specs/2026-12-16-requests-workbench-design.md](../specs/2026-12-16-requests-workbench-design.md)

## Global Constraints

- Stack: Tauri 2 + Rust (`apps/panguyuban-desktop/src-tauri/src/`), React 18 + TypeScript (`apps/panguyuban-desktop/src/`), SQLite `app_data` via `check_app_data_key`.
- Dependencies: Only enable existing `reqwest` features (`multipart`, `gzip`, `deflate`, `brotli`) in `apps/panguyuban-desktop/src-tauri/Cargo.toml`; zero new Cargo crates and zero new npm editor libraries (no Monaco/CodeMirror).
- Browser-preview fallback: Every new Tauri invoke in `apps/panguyuban-desktop/src/api.ts` must degrade cleanly when `window.__TAURI_INTERNALS__` is absent so `npm run dev` and `npm run build` keep working.
- Security: Environment values must never be written into the git collections folder; resolved `{{var}}` values must never overwrite saved request templates; `SavedExample` capture must redact active secret env values, `Authorization`, and `Set-Cookie`.
- Styling: Reuse Panguyuban CSS variables (`tokens.css`), `.tabbar`, `.req-*` conventions, and keep response rendering to the 2-DOM-node `<pre>` gutter + body model.

## Review Focus

- **Path traversal / symlink escape in `requests_store.rs`:** `rel_path` containing `..`, leading `/`, or targeting the workspace root itself must be rejected before touching the filesystem (tested in Task 2).
- **Duplicate query params on Postman v2.1 import:** When `url.raw` includes `?a=1&b=2` and `url.query[]` also defines `a` and `b`, strip the query suffix from `url` so sending does not duplicate parameters (tested in Task 3).
- **Single-pass `{{var}}` substitution & secret redaction:** A variable whose value contains `{{other}}` must not double-expand, and secret env values echoed in response headers/body or URL previews must be redacted consistently (tested in Task 4).
- **External `git pull` conflict detection:** `requests_write_item` must reject writes when `expected_hash` does not match current file bytes unless `force: true` is passed (tested in Task 2).
- **In-flight HTTP cancellation & large bodies:** Cancelling a slow request by `request_id` must abort the Tokio task cleanly and remove it from the registry without affecting subsequent requests; bodies >2 MB stay capped (tested in Task 1).

---

### Task 1: Rust HTTP Engine Upgrades (`http.rs`)

**Files:**
- Modify: `apps/panguyuban-desktop/src-tauri/Cargo.toml:26`
- Modify: `apps/panguyuban-desktop/src-tauri/src/http.rs`
- Modify: `apps/panguyuban-desktop/src-tauri/src/lib.rs` (register `HttpRegistry` state, update `send_http`, add `cancel_http`)

**Interfaces:**
- Consumes: `terminal::expand_home` (existing in `src-tauri/src/terminal.rs`)
- Produces:
  - `http::HttpRegistry` (Tauri managed state with `cancel(&self, request_id: &str) -> bool`)
  - `http::BodyPayload` (`None` | `Raw { text }` | `UrlEncoded { fields }` | `Multipart { parts }`, `#[serde(tag = "mode", rename_all = "camelCase")]`)
  - `http::MultipartPart` (`Text { name, value }` | `File { name, path }`, `#[serde(tag = "kind", rename_all = "camelCase")]`)
  - `http::HttpRequest` (`request_id: Option<String>`, `method`, `url`, `headers`, `body: Option<String>`, `body_payload: Option<BodyPayload>`)
  - `http::HttpResponse` (existing fields + `final_url: String`)
  - Tauri commands: `send_http(registry, request)` and `cancel_http(registry, request_id)`

- [ ] **Step 1: Enable `reqwest` features in `Cargo.toml`**

In `apps/panguyuban-desktop/src-tauri/Cargo.toml`, update line 26 to:
`reqwest = { version = "0.12", default-features = false, features = ["json", "rustls-tls", "multipart", "gzip", "deflate", "brotli"] }`

- [ ] **Step 2: Write failing Rust unit tests in `http.rs`**

Add `#[tokio::test]` cases to `apps/panguyuban-desktop/src-tauri/src/http.rs`:
- `sends_urlencoded_and_reports_final_url`: sends `BodyPayload::UrlEncoded { fields: vec![("a".into(), "1 2".into())] }` to local echo server, asserts received body contains `a=1+2` (or `a=1%202`) and `res.final_url` starts with `http://127.0.0.1:`.
- `sends_multipart_text_and_file`: writes a temp file `"hello-bytes"`, sends `BodyPayload::Multipart` with one `Text` part and one `File` part, asserts server received `multipart/form-data`, field name, filename, and `"hello-bytes"`.
- `cancels_in_flight_request`: local listener accepts TCP connection and holds it open without writing; spawns `send_with_registry` with `request_id: Some("req-1".into())`, calls `registry.cancel("req-1")`, asserts `send_with_registry` returns `Err` containing `"Cancelled"` within 1 second and registry map is empty afterward.

- [ ] **Step 3: Run tests to verify they fail**

Run: `cargo test --manifest-path apps/panguyuban-desktop/src-tauri/Cargo.toml http::tests`
Expected: FAIL (missing `BodyPayload`, `HttpRegistry`, `send_with_registry`, `final_url`).

- [ ] **Step 4: Implement `BodyPayload`, `HttpRegistry`, cancellation, and `final_url` in `http.rs` and wire into `lib.rs`**

- Add `BodyPayload`, `MultipartPart`, `HttpRegistry` (wrapping `Arc<Mutex<HashMap<String, tokio::sync::oneshot::Sender<()>>>>`), `send_with_registry(registry: &HttpRegistry, req: HttpRequest) -> Result<HttpResponse, String>` (keep `send(req)` delegating with a local empty registry so existing tests stay green).
- Expand `~` on `MultipartPart::File.path` via `crate::terminal::expand_home`, read bytes with `tokio::fs::read`, set `file_name` from `Path::file_name()`.
- Race `builder.send()` + chunk reading against the `oneshot::Receiver<()>` via `tokio::select!`; clean up the `request_id` entry with a drop guard so aborted/errored/completed requests never leak entries.
- Capture `res.url().to_string()` into `final_url`.
- In `lib.rs`: add `.manage(http::HttpRegistry::default())`, update `send_http` to accept `tauri::State<'_, http::HttpRegistry>`, add `cancel_http(registry, request_id) -> bool`, and register `cancel_http` in `invoke_handler`.

- [ ] **Step 5: Run tests to verify they pass**

Run: `cargo test --manifest-path apps/panguyuban-desktop/src-tauri/Cargo.toml http::tests`
Expected: PASS (all existing + 3 new tests pass).

- [ ] **Step 6: Commit**

```bash
git add apps/panguyuban-desktop/src-tauri/Cargo.toml apps/panguyuban-desktop/src-tauri/src/http.rs apps/panguyuban-desktop/src-tauri/src/lib.rs
git commit -m "feat(http): add multipart, compression, final_url, and request cancellation"
```

---

### Task 2: Rust Git-Backed Collection Store (`requests_store.rs`)

**Files:**
- Create: `apps/panguyuban-desktop/src-tauri/src/requests_store.rs`
- Modify: `apps/panguyuban-desktop/src-tauri/src/lib.rs` (add `mod requests_store;`, whitelist `"requests_meta"` & `"requests_envs"` in `check_app_data_key`, register 9 commands)

**Interfaces:**
- Consumes: `terminal::expand_home`
- Produces:
  - `WorkspaceTree { root: String, collections: Vec<CollectionNode> }`
  - `CollectionNode { id, name, rel_path, description, auth, variables, order, scripts, folders: Vec<FolderNode>, requests: Vec<RequestSummary> }`
  - `FolderNode { id, name, rel_path, description, auth, order, scripts, folders: Vec<FolderNode>, requests: Vec<RequestSummary> }`
  - `RequestSummary { id, name, method, url, rel_path, folder_path, example_count }`
  - `ReadItemResult { item: serde_json::Value, hash: String }`
  - `ImportedCollectionPayload { meta: serde_json::Value, folders: Vec<ImportedFolderPayload>, requests: Vec<serde_json::Value> }` (recursive)
  - Tauri commands (all `#[serde(rename_all = "camelCase")]` on DTOs):
    - `requests_load_workspace(root: String) -> Result<WorkspaceTree, String>`
    - `requests_read_item(root: String, rel_path: String) -> Result<ReadItemResult, String>`
    - `requests_write_item(root: String, rel_path: String, item: serde_json::Value, expected_hash: Option<String>, force: bool) -> Result<String, String>`
    - `requests_write_meta(root: String, rel_path: String, meta: serde_json::Value) -> Result<(), String>`
    - `requests_create_folder(root: String, parent_rel_path: String, slug: String, is_collection: bool, meta: serde_json::Value) -> Result<String, String>`
    - `requests_import_collection(root: String, slug: String, tree: ImportedCollectionPayload, mode: String) -> Result<String, String>` (`mode`: `"copy"` | `"replace"`)
    - `requests_delete_path(root: String, rel_path: String) -> Result<(), String>`
    - `requests_move_item(root: String, from_rel_path: String, to_dir_rel_path: String) -> Result<String, String>`
    - `pick_local_path(kind: String) -> Result<Option<String>, String>`

- [ ] **Step 1: Write failing unit tests in `requests_store.rs`**

Create `apps/panguyuban-desktop/src-tauri/src/requests_store.rs` with stub signatures and `#[cfg(test)] mod tests` using unique temp directories (`std::env::temp_dir().join(...)`):
- `slugify_and_collision_suffixes`: verifies `"User Auth / Login!"` → `"user-auth-login"`, empty → `"untitled"`, and repeated creation produces `slug`, `slug-2`, `slug-3`.
- `load_workspace_reads_nested_tree_and_ignores_dotfiles`: writes `_collection.json`, nested `_folder.json`, two request JSONs (one with 2 examples), plus `.git/config` and `.DS_Store`; asserts `load_workspace` returns exact tree, `example_count == 2`, `order` respected, unrecognized files appended alphabetically, dotfiles ignored.
- `read_and_write_detects_hash_conflict`: writes item, reads `{ item, hash }`, edits file externally on disk, asserts `write_item(..., Some(old_hash), false)` returns `Err` starting with `"CONFLICT:"`, and `write_item(..., Some(old_hash), true)` succeeds and returns new hash.
- `import_collection_copy_vs_replace`: imports a collection twice with `"copy"` → creates `<slug>` and `<slug>-2`; imports again with `"replace"` → atomically replaces `<slug>` with new content without leaving stale files.
- `rejects_path_traversal_and_root_delete`: asserts `read_item(root, "../secret.json")`, `write_item(root, "/etc/passwd", ...)`, `delete_path(root, "")`, and `delete_path(root, ".")` all return `Err`.
- `move_item_relocates_file_and_returns_new_rel_path`: moves a request JSON into a subfolder and verifies source removed, destination readable, new `rel_path` returned.

- [ ] **Step 2: Run tests to verify they fail**

Run: `cargo test --manifest-path apps/panguyuban-desktop/src-tauri/Cargo.toml requests_store::tests`
Expected: FAIL (`unimplemented!()` / compilation errors before wiring `mod requests_store;`).

- [ ] **Step 3: Implement `requests_store.rs` and wire commands + `check_app_data_key` in `lib.rs`**

- Implement safe path resolution (`resolve_inside_root(root, rel_path)` rejecting `Component::ParentDir`, `Component::RootDir`, `Component::Prefix`, and verifying canonicalized parent stays under canonicalized `root`).
- Implement deterministic 64-bit FNV-1a hex content hash (zero extra crates) for optimistic conflict checks (`"CONFLICT: File changed on disk"`).
- Implement atomic file write (`write_json_atomic`: pretty JSON + trailing `\n` to `.tmp-<uuid>` in same directory, then `fs::rename`).
- Implement `requests_import_collection`: `"copy"` deduplicates slug (`-2`, `-3`), `"replace"` writes to a sibling staging dir `.import-<uuid>` then swaps with `<slug>` cleanly.
- Implement `pick_local_path`: on `#[cfg(target_os = "macos")]` runs `osascript -e 'POSIX path of (choose folder)'` or `'POSIX path of (choose file)'` (returning `Ok(None)` on user cancel exit code); on other platforms returns `Ok(None)`.
- In `lib.rs`: add `mod requests_store;`, whitelist `"requests_meta"` and `"requests_envs"` in `check_app_data_key`, add thin `#[tauri::command]` wrappers using `tokio::task::spawn_blocking`, and register all 9 commands in `invoke_handler`.

- [ ] **Step 4: Run Rust tests to verify they pass**

Run: `cargo test --manifest-path apps/panguyuban-desktop/src-tauri/Cargo.toml`
Expected: PASS (all existing + new `requests_store` and `http` tests pass).

- [ ] **Step 5: Commit**

```bash
git add apps/panguyuban-desktop/src-tauri/src/requests_store.rs apps/panguyuban-desktop/src-tauri/src/lib.rs
git commit -m "feat(requests): add git-backed workspace store and path picker commands"
```

---

### Task 3: Frontend Types & Full Postman v2.1 Importer

**Files:**
- Create: `apps/panguyuban-desktop/src/requests_types.ts`
- Modify: `apps/panguyuban-desktop/src/postman.ts`
- Create: `apps/panguyuban-desktop/src/postman.check.mjs`

**Interfaces:**
- Consumes: none
- Produces:
  - `requests_types.ts`: `KeyValueRow`, `FormDataRow`, `AuthConfig`, `BodyConfig`, `PreservedScripts`, `SavedExample`, `RequestFile`, `FolderMeta`, `CollectionMeta`, `EnvVariable`, `EnvironmentConfig`, `EnvironmentsDoc`, `RequestSummary`, `FolderNode`, `CollectionNode`, `WorkspaceTree`, `ReadItemResult`, `ImportedFolderPayload`, `ImportedCollectionPayload`, `EnvironmentStore`, `RequestsMeta`, `OpenTabRef`
  - `postman.ts`:
    - `parsePostmanCollection(text: string): ImportedCollectionPayload`
    - `parsePostmanEnvironment(text: string): EnvironmentConfig`
    - `slugify(name: string): string`

- [ ] **Step 1: Create `apps/panguyuban-desktop/src/requests_types.ts`**

Define all TypeScript types matching the spec's Data Model and Task 2's `#[serde(rename_all = "camelCase")]` Rust DTOs verbatim (`schemaVersion: 1`, `RequestFile` with `pathParams?: KeyValueRow[]`, `SavedExample`, `AuthConfig`, `BodyConfig`, `EnvironmentsDoc`, `EnvironmentStore`, `WorkspaceTree`, `RequestsMeta`).

- [ ] **Step 2: Write failing tests in `apps/panguyuban-desktop/src/postman.check.mjs`**

Test cases using `node:assert/strict`:
- Nested folder collection v2.1: preserves 2-level nested folder hierarchy, collection `variables` and `auth`, folder `auth` (`bearer`), request `auth` (`inherit` when omitted vs `apikey` / `basic` / `none`), keeps `{{baseUrl}}` and `:userId` unexpanded in `url`.
- Duplicate query string prevention: when `url.raw` is `"{{baseUrl}}/users/:userId?page=1&limit=10"` and `url.query` has `page` (enabled) and `limit` (disabled), asserts `request.url === "{{baseUrl}}/users/:userId"`, `request.params` has both rows with `enabled` preserved, and `request.pathParams` has `[{ key: "userId", value: "42", enabled: true }]` from `url.variable`.
- Body modes: verifies `raw` (json/xml/text), `urlencoded`, `formdata` (text + file `src`), and `graphql` (`query` + `variables`).
- Saved response examples (`item.response[]`): preserves example `name`, `status` (code), `statusText`, `headers`, `body`, and `originalRequest` snapshot.
- Preserved scripts (`event[]`): preserves raw `prerequest` and `test` `exec` arrays on collection, folder, and request.
- Environment import (`parsePostmanEnvironment`): maps `type: "secret"` → `secret: true`, `enabled: false` preserved, auto-sets `color: "red"` and `isProtected: true` for names matching `prod|production|live` (case-insensitive) and `color: "none"` / `isProtected: false` otherwise.
- Invalid JSON / missing `item` array throws descriptive `Error`.

- [ ] **Step 3: Run test to verify it fails**

Run: `node apps/panguyuban-desktop/src/postman.check.mjs`
Expected: FAIL (`parsePostmanCollection` / `parsePostmanEnvironment` not exported).

- [ ] **Step 4: Implement `parsePostmanCollection`, `parsePostmanEnvironment`, and `slugify` in `apps/panguyuban-desktop/src/postman.ts`**

- Keep `{{var}}` and `:param` placeholders untouched (remove old static variable expansion).
- Strip query string from `url.raw` only when `url.query` is a non-empty array (if `url.raw` has query params and `url.query` is absent, parse or keep as-is cleanly).
- Map Postman `auth` arrays (`[{ key, value }]`) for `bearer`, `basic`, `apikey`, `noauth`; default request auth to `{ type: "inherit" }` when `req.auth` is omitted.
- Map `item.response[]` to `SavedExample[]` and `event[]` to `PreservedScripts`.
- Assign deterministic UUIDs via `crypto.randomUUID()` and populate `order: string[]` on each collection and folder in input order.

- [ ] **Step 5: Run test to verify it passes**

Run: `node apps/panguyuban-desktop/src/postman.check.mjs`
Expected: PASS (`postman: ok`).

- [ ] **Step 6: Commit**

```bash
git add apps/panguyuban-desktop/src/requests_types.ts apps/panguyuban-desktop/src/postman.ts apps/panguyuban-desktop/src/postman.check.mjs
git commit -m "feat(requests): add workbench types and full Postman v2.1 importer"
```

---

### Task 4: Core Request Logic & Local Environment Store

**Files:**
- Create: `apps/panguyuban-desktop/src/requests_logic.ts`
- Create: `apps/panguyuban-desktop/src/requests_logic.check.mjs`

**Interfaces:**
- Consumes: `requests_types.ts`, `api.ts` (`appDataGet`, `appDataSet` — injected or lazily imported so `.check.mjs` runs in pure Node without DOM/Tauri!)
- Produces:
  - `buildVariableMap(activeEnv: EnvironmentConfig | null, collectionVars: KeyValueRow[], globals: EnvVariable[]): Map<string, { value: string; secret: boolean; source: "env" | "collection" | "global" }>`
  - `substituteVars(input: string, vars: VarMap, options?: { redactSecrets?: boolean }): { text: string; unresolved: string[]; usedSecrets: string[] }`
  - `resolvePathParams(url: string, pathParams: KeyValueRow[] | undefined, vars: VarMap, options?: { redactSecrets?: boolean }): { url: string; unresolved: string[] }`
  - `resolveEffectiveAuth(requestAuth: AuthConfig, ancestors: { name: string; auth: AuthConfig }[]): { auth: AuthConfig; inheritedFrom: string | null }`
  - `hasLiteralCredential(auth: AuthConfig): boolean`
  - `prepareOutgoingRequest(req: RequestFile, activeEnv: EnvironmentConfig | null, collectionVars: KeyValueRow[], globals: EnvVariable[], ancestors: { name: string; auth: AuthConfig }[]): { method: string; url: string; headers: [string, string][]; bodyPayload: BodyPayload; unresolved: string[]; usedSecretValues: string[] }`
  - `buildCurlCommand(prepared: { method: string; url: string; headers: [string, string][]; bodyPayload: BodyPayload }): string`
  - `redactExampleCapture(response: { status: number; statusText: string; headers: [string, string][]; body: string }, secretValues: string[]): { headers: KeyValueRow[]; body: string; redactedCount: number }`
  - `searchWorkspaceTree(tree: WorkspaceTree, query: string): SearchHit[]` (`{ kind: "folder" | "request"; collectionId: string; folderPath: string; score: number; summary?: RequestSummary; relPath: string; name: string }`)
  - `computeLineDiff(left: string, right: string): DiffLine[]` (`{ kind: "same" | "add" | "del"; text: string }`)
  - `extractJsonPaths(jsonText: string, maxEntries?: number): { path: string; preview: string; value: string }[]`
  - `createLocalEnvironmentStore(get: (k: string) => Promise<string | null>, set: (k: string, v: string) => Promise<void>): EnvironmentStore`

- [ ] **Step 1: Write failing tests in `apps/panguyuban-desktop/src/requests_logic.check.mjs`**

Test cases using `node:assert/strict`:
- Variable precedence & single-pass non-recursion: active env overrides collection overrides global; disabled rows ignored; value `"{{other}}"` is NOT re-expanded; unresolved keys collected once; `redactSecrets: true` replaces secret values with `"•••"`.
- Path params (`:id`): substitutes `:userId` after `{{var}}` substitution and URI-encodes spaces/slashes without mangling `https://host:8080/users/:userId`.
- Auth inheritance & literal warning: `inherit` walks nearest folder → collection → `none` and reports `inheritedFrom`; `hasLiteralCredential` returns `true` for `{ type: "bearer", token: "sk_live_123" }` and `false` for `{ type: "bearer", token: "{{apiToken}}" }`.
- `prepareOutgoingRequest`: applies Bearer/Basic/API-Key (without overriding explicit `Authorization` header), builds query string, GraphQL JSON body, urlencoded fields, and multipart parts (substituting `{{var}}` in file paths).
- `buildCurlCommand`: produces valid POSIX single-quoted `curl` with `-X`, `-H`, `--data-raw`, `--data-urlencode`, and `-F 'file=@/tmp/a.png'`.
- `redactExampleCapture`: strips active secret values (length >= 3) from headers and body, always redacts `Authorization` and `Set-Cookie` headers to `[REDACTED]`, reports `redactedCount`.
- `searchWorkspaceTree`: folder-first ranking — query `"payments"` ranks folder `"Payments"` and requests under `"Payments"` above a request outside it named `"get-payments-note"`; multi-term `"payments refund"` matches folder + request together.
- `computeLineDiff`: detects added, removed, and unchanged lines accurately.
- `extractJsonPaths`: extracts nested scalar paths like `$.data.token` and `$.items[0].id` as string values.
- `createLocalEnvironmentStore`: round-trips `EnvironmentsDoc` through mock `get`/`set` functions and falls back to empty default doc on corrupt JSON.

- [ ] **Step 2: Run test to verify it fails**

Run: `node apps/panguyuban-desktop/src/requests_logic.check.mjs`
Expected: FAIL (`Cannot find module './requests_logic.ts'`).

- [ ] **Step 3: Implement `apps/panguyuban-desktop/src/requests_logic.ts`**

Keep every function pure and dependency-free so Node runs it directly without DOM/Tauri globals. Handle `https://host:8080/path/:id` carefully in `resolvePathParams` by only matching `:param` after the scheme+authority path boundary (segment-level `/:([A-Za-z_][\w-]*)/g`).

- [ ] **Step 4: Run test to verify it passes**

Run: `node apps/panguyuban-desktop/src/requests_logic.check.mjs`
Expected: PASS (`requests_logic: ok`).

- [ ] **Step 5: Commit**

```bash
git add apps/panguyuban-desktop/src/requests_logic.ts apps/panguyuban-desktop/src/requests_logic.check.mjs
git commit -m "feat(requests): add variable/auth resolution, search, diff, redaction, and env store"
```

---

### Task 5: Frontend API Bridge & `useRequests` Workbench State

**Files:**
- Modify: `apps/panguyuban-desktop/src/api.ts:605-651`
- Create: `apps/panguyuban-desktop/src/use_requests.ts` (clean dedicated hook module imported & re-exported by `Requests.tsx` so `Requests.tsx` stays focused on rendering)

**Interfaces:**
- Consumes: `requests_types.ts`, `requests_logic.ts`, `postman.ts`, `api.ts`
- Produces:
  - `api.ts`: updated `HttpRequest`, `HttpResponse`, `BodyPayload`, `MultipartPart`, plus `cancelHttp`, `requestsLoadWorkspace`, `requestsReadItem`, `requestsWriteItem`, `requestsWriteMeta`, `requestsCreateFolder`, `requestsImportCollection`, `requestsDeletePath`, `requestsMoveItem`, `pickLocalPath`
  - `use_requests.ts`: `useRequests()` returning `{ loaded, loadError, workspace, workspaceDir, setWorkspaceDir, reloadWorkspace, envsDoc, activeEnv, setActiveEnv, saveEnvsDoc, tabs, currentTab, currentOutcome, previousResponse, dirtyIds, selectTab, openSavedRequest, openScratchTab, closeTab, updateCurrentDraft, saveCurrentTab, promoteScratchToCollection, sendCurrent, cancelCurrent, importPostmanCollectionFile, importPostmanEnvironmentFile, createCollection, createFolder, createRequestInFolder, renameNode, duplicateRequest, deleteNode, updateNodeMeta, saveExampleOnCurrent, deleteExampleOnCurrent, pendingConfirm, resolveConfirm, pendingConflict, resolveConflict, pendingImportCollision, resolveImportCollision }`

- [ ] **Step 1: Update `apps/panguyuban-desktop/src/api.ts`**

- Update `HttpRequest` to add optional `request_id?: string` and `body_payload?: BodyPayload`; keep `body?: string` for compatibility. Add `final_url: string` to `HttpResponse`.
- Add `cancelHttp(requestId: string): Promise<boolean>` and all 9 `requests_*` + `pickLocalPath` wrappers with clean non-Tauri browser fallbacks (in-memory workspace fallback when `window.__TAURI_INTERNALS__` is absent, `pickLocalPath` returning `null`).

- [ ] **Step 2: Implement `apps/panguyuban-desktop/src/use_requests.ts`**

- Loads `requests_meta` (`workspaceDir` defaulting to `~/Documents/Panguyuban/Requests`, `openTabRefs`, `collapsedIds`), `requests_envs` via `LocalEnvironmentStore`, legacy `"requests"` scratch tabs (migrating old `RequestDraft` shape cleanly into `RequestFile` scratch tabs so existing drafts are never lost), and calls `requestsLoadWorkspace(workspaceDir)`.
- Tab management:
  - Clicking a saved request focuses its tab if already open, or loads it via `requestsReadItem` (storing `{ item, diskHash, dirty: false }`).
  - Editing updates in-memory draft and marks `dirty: true`; `saveCurrentTab(force?)` writes via `requestsWriteItem` and catches `"CONFLICT:"` to set `pendingConflict` (Overwrite vs Reload).
  - `reloadWorkspace()` re-scans disk, refreshes clean open tabs silently, and flags dirty open tabs whose disk hash changed.
- Send & Guard:
  - Resolves variables, path params, and inherited auth via `prepareOutgoingRequest`.
  - If `activeEnv?.isProtected` and method is not `GET`/`HEAD`/`OPTIONS`, sets `pendingConfirm` (resolved URL + method + env name) before sending; confirming executes `sendHttp` with a fresh `request_id` UUID.
  - Stores previous response per tab so the Diff toggle works immediately on the second send.
  - `cancelCurrent()` calls `cancelHttp(requestId)`.
- Postman Import:
  - Collection import checks if `slugify(name)` exists in `workspace.collections`; if yes, sets `pendingImportCollision` (`copy` vs `replace`); otherwise writes directly and expands the new collection.
  - Environment import merges into `envsDoc` (replacing same-name env if confirmed, or adding new) and switches `activeId` to it.

- [ ] **Step 3: Type-check with `tsc --noEmit`**

Run: `npm --prefix apps/panguyuban-desktop run build`
Expected: PASS (no TypeScript or Vite bundling errors; existing `Requests.tsx` still compiles).

- [ ] **Step 4: Commit**

```bash
git add apps/panguyuban-desktop/src/api.ts apps/panguyuban-desktop/src/use_requests.ts
git commit -m "feat(requests): add API bindings and workbench state hook"
```

---

### Task 6: Sidebar Tree, Folder-First Quick-Jump (`⌘K`), and Environments Modal

**Files:**
- Create: `apps/panguyuban-desktop/src/RequestsSidebar.tsx`
- Create: `apps/panguyuban-desktop/src/RequestsEnvsModal.tsx`

**Interfaces:**
- Consumes: `requests_types.ts`, `requests_logic.ts` (`searchWorkspaceTree`), `use_requests.ts` (`RequestsState`)
- Produces:
  - `RequestsSidebar` component (workspace folder path bar with Browse/Reload/Open-in-Finder, instant folder-first filter input, nested Collections → Folders → Requests tree with inline actions & Collection/Folder settings drawer/popover)
  - `RequestsQuickJumpModal` component (`⌘K` overlay with folder-first ranked results, arrow-key navigation, `Enter` to open)
  - `RequestsEnvsModal` component (Manage Environments & Globals modal: create/rename/delete env, color picker `none|green|blue|amber|red`, Protected/Prod checkbox, key/value/secret table with masked `••••` toggle, Import `.postman_environment.json` button, clear note on local-only storage & future Passbolt seam)

- [ ] **Step 1: Implement `apps/panguyuban-desktop/src/RequestsSidebar.tsx`**

- Top workspace bar: shows folder basename + tooltip of full path, **Reload** button, **Open in Finder** button (`openAgentFolder`), and gear toggle to edit `workspaceDir` (with **Browse…** calling `pickLocalPath("folder")`).
- Instant search input (placeholder `"Filter folders or requests… (/)"`): uses `searchWorkspaceTree` when non-empty to auto-expand matching folders and rank folder matches first; `ArrowDown`/`ArrowUp`/`Enter` opens the highlighted request directly from keyboard.
- Recursive tree view (`Collections → Folders → Requests`):
  - Collections & folders show expand chevron, name, and hover actions (`+ Req`, `+ Folder`, `Settings`, `Delete`).
  - Requests show colored method pill (`GET`, `POST`, etc.), name, and subtle example count badge when `exampleCount > 0`, plus hover actions (`Duplicate`, `Delete`).
  - Clicking `Settings` on a collection or folder opens a compact inline/modal editor for its `name`, `description`, `auth`, and (for collections) `variables`.
- Export `RequestsQuickJumpModal` triggered by `⌘K` when in Requests view, displaying folder matches first with their child requests grouped underneath.

- [ ] **Step 2: Implement `apps/panguyuban-desktop/src/RequestsEnvsModal.tsx`**

- Left rail: `Globals` + list of environments (with color dot + shield icon if `isProtected`) + `+ New environment` + `Import Postman Env`.
- Right pane: Environment name, color accent pills (`none`, `green`, `blue`, `amber`, `red`), **Protected (confirm before POST/PUT/PATCH/DELETE)** toggle, and variable table (`enabled`, `key`, `value` masked when `secret` is checked with per-row eye reveal button, `secret` checkbox, delete row).
- Displays a quiet footer badge: `"Stored locally (never written to your git collections folder)"`.

- [ ] **Step 3: Type-check with `tsc --noEmit`**

Run: `npm --prefix apps/panguyuban-desktop run build`
Expected: PASS (0 TypeScript errors).

- [ ] **Step 4: Commit**

```bash
git add apps/panguyuban-desktop/src/RequestsSidebar.tsx apps/panguyuban-desktop/src/RequestsEnvsModal.tsx
git commit -m "feat(requests): add sidebar tree, quick-jump modal, and environments editor"
```

---

### Task 7: Request Editor, Examples, Lightweight Response Viewer, and Styles

**Files:**
- Create: `apps/panguyuban-desktop/src/RequestsResponse.tsx`
- Modify: `apps/panguyuban-desktop/src/Requests.tsx`
- Modify: `apps/panguyuban-desktop/src/styles/app.css`

**Interfaces:**
- Consumes: `use_requests.ts`, `RequestsSidebar.tsx`, `RequestsEnvsModal.tsx`, `requests_logic.ts`, `requests_types.ts`
- Produces:
  - `RequestsResponse` component (status/time/size/final-url bar, `⌘F` in-response search with match count & scroll-to-match without inflating DOM, Pretty/Raw/Wrap toggles, Copy body, Save-as-Example modal with secret redaction preview, Extract-to-Env popover, Diff view against previous response or any saved example, Headers tab)
  - Updated `Requests.tsx` exporting `useRequests` and `RequestsView` (exact same export contract consumed by `App.tsx:57,206,1799` — zero changes needed in `App.tsx`!)

- [ ] **Step 1: Implement `apps/panguyuban-desktop/src/RequestsResponse.tsx`**

- Preserves the fast 2-DOM-node `<pre>` gutter + `<pre>` text view (`CodeView`).
- Adds in-response search bar (`⌘F` when focus is inside response pane, or Search button): computes match line offsets in plain JS, displays `N / M` counter with Next/Prev buttons that scroll the `<pre>` container directly to the matching line (no thousands of `<mark>` DOM nodes!).
- Adds **Save as example** button → opens lightweight modal pre-filled with redacted response (`redactExampleCapture`), warns if active env is Protected, lets user edit name/body before saving into `<request-slug>.json`.
- Adds **Extract to env** button (when response is JSON) → popover listing `extractJsonPaths` matches with filter input; clicking a path picks target env variable name and saves it into the active environment (or globals if no env active).
- Adds **Diff** toggle → compares current pretty response against previous response or any selected `SavedExample` using `computeLineDiff`.

- [ ] **Step 2: Rewrite `apps/panguyuban-desktop/src/Requests.tsx` integrating the full workbench**

- Keep exact exports `useRequests`, `Requests`, and `RequestsView` so `App.tsx` stays untouched.
- Top bar: sidebar toggle button, scrollable open tabs (method badge, tab name, dirty dot `•`, close `×`), `+` scratch tab, prominent **Environment Switcher** dropdown (color dot + name + shield when protected), **Envs** button, **Import** dropdown (`Postman Collection`, `Postman Environment`).
- Global Requests keyboard shortcuts: `⌘K` (Quick-jump modal), `⌘S` (Save / Save to collection), `⌘↵` (Send), `Escape` (close modals / cancel search).
- Main workspace split: collapsible `RequestsSidebar` + Request/Response stage (with vertical/horizontal split toggle).
- Request editor:
  - Protected environment top banner when `activeEnv?.isProtected`.
  - Conflict banner when dirty tab drifted on disk (`Reload` / `Overwrite on save`).
  - URL bar: Method select, URL input, **Send** / **Cancel** button, **Save** / **Save to…** button, **Copy cURL** button.
  - Resolved URL preview strip directly below URL input whenever `{{...}}` or `:param` exists (secrets redacted as `•••` with reveal toggle, unresolved vars highlighted in warning color).
  - 6 sub-tabs:
    1. `Params`: Path Variables (`pathParams`, auto-detected from `:param` in URL or imported `url.variable[]`) + Query Parameters (`params`).
    2. `Auth`: `Inherit from parent` (showing exact ancestor name & type), `None`, `Bearer`, `Basic`, `API Key`, with subtle inline warning when `hasLiteralCredential` is true.
    3. `Headers`: key-value editor with enable/disable + descriptions.
    4. `Body`: `none`, `raw` (`json` / `xml` / `text` with **Format JSON** button), `urlencoded` (KV editor), `formdata` (Text/File rows with **Browse…** calling `pickLocalPath("file")`), `graphql` (Query + Variables JSON textareas).
    5. `Examples (N)`: list of `SavedExample` entries; clicking one inspects status/headers/body/originalRequest with **Compare with live response** and **Delete**.
    6. `Docs`: request description editor + read-only preserved Postman scripts preview (if any were imported).
- Modals for: Protected-env write confirmation, Save-to-collection picker (for scratch tabs), Save conflict prompt, Re-import collection collision (`Import as copy` vs `Replace existing`), Unsaved-tab close confirmation.

- [ ] **Step 3: Style the workbench in `apps/panguyuban-desktop/src/styles/app.css`**

Add clean, responsive `.req-*` styles matching Panguyuban's `tokens.css` palette (sidebar tree, method colors, env pill accents, protected red strip, URL preview strip, diff add/del tinting, search bar, modals, horizontal/vertical split toggle).

- [ ] **Step 4: Run full verification suite**

Run all checks:
1. `cargo test --manifest-path apps/panguyuban-desktop/src-tauri/Cargo.toml`
2. `node apps/panguyuban-desktop/src/postman.check.mjs && node apps/panguyuban-desktop/src/requests_logic.check.mjs`
3. Run all existing `.check.mjs` tests in `apps/panguyuban-desktop/src/` to ensure zero regressions.
4. `npm --prefix apps/panguyuban-desktop run build`

Expected: ALL PASS with zero errors or warnings.

- [ ] **Step 5: Commit**

```bash
git add apps/panguyuban-desktop/src/Requests.tsx apps/panguyuban-desktop/src/RequestsResponse.tsx apps/panguyuban-desktop/src/styles/app.css
git commit -m "feat(requests): build full Requests workbench UI, examples viewer, and styles"
```
