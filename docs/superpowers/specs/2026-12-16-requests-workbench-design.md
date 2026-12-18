# Requests Workbench Design

Date: 2026-12-16

## Intent & Why

Panguyuban's existing **Requests** view (`apps/panguyuban-desktop/src/Requests.tsx`) is a minimal tab strip that flattens imported Postman collections into tabs, bakes variables in statically on import, and has no folder hierarchy, search, environments, auth helpers, or saved response examples.

The goal is to upgrade **Requests** into a fast, low-RAM HTTP workbench that replaces Postman for day-to-day API work—keeping Postman's familiar mental model (collections, nested folders, requests, saved response examples, environments) while fixing the biggest pain points of both Postman and Hoppscotch:

- **Speed & memory over Postman:** Native Rust HTTP execution (`reqwest`) and a lightweight React UI (no Electron bloat, no heavy Monaco/DOM trees, no cloud sync overhead or AI popups).
- **Git-first collections, secret-safe environments:** Collections and folders live as plain, diff-friendly JSON files inside a single user-selected folder on disk (syncable in one GitHub repo), while environment values stay strictly local outside git—with a clean storage seam for Passbolt later.
- **Better daily ergonomics than both:** Folder-first instant search, unmistakable environment indicator with production write-guard, saved response examples from Postman collections preserved and inspectable, request cancellation, response search, copy-as-`curl`, and quick JSON value extraction into environment variables.

---

## Goals

1. **Nested collections & folders on disk (one big Git folder):**
   - Replace flattened collection tabs with a real multi-level tree: **Collections → Folders (arbitrarily nested) → Requests** (each with optional **Saved Examples**).
   - Store collections inside one configurable local folder (designed to be a single git repository).
   - Support creating, renaming, duplicating, moving/reordering, and deleting collections, folders, requests, and examples directly on disk.
   - Support reloading from disk after `git pull` / external edits.
2. **Full Postman v2.1 import (collections + environments):**
   - Import `.postman_collection.json` preserving nested folder hierarchy, request method, URL (keeping `{{variable}}` placeholders intact), query params, headers, auth (`inherit`, `none`, `bearer`, `basic`, `apikey`), body modes (`none`, `raw` JSON/XML/text, `urlencoded`, `formdata` text & file rows, `graphql`), descriptions, collection/folder variables, and **saved response examples** (`item.response[]`).
   - Preserve raw Postman `event` scripts (`prerequest` / `test`) as passthrough metadata in the saved JSON so nothing is discarded on import.
   - Import `.postman_environment.json` into Panguyuban's local environment store (respecting Postman's `type: "secret"` flag).
3. **Folder-first search & quick jump:**
   - Instant filtering in the sidebar tree plus a `⌘K` quick-jump modal (scoped to Requests) that matches **folder paths first** and lists requests grouped under matching folders—matching how developers naturally locate endpoints ("find the folder first, then pick the request").
4. **Environment switcher + secure local storage (Passbolt-ready seam):**
   - Prominent environment selector in the Requests header with optional color accent and a **Protected / Production** toggle.
   - Clear variable resolution order with hover/inline resolved URL preview so the user always sees what URL will actually fire before hitting Send.
   - Store environments locally outside the git folder (`app_data` SQLite with `localStorage` fallback outside Tauri for v1), masking secret-flagged values in the UI by default, behind a clean `EnvironmentStore` interface ready for macOS Keychain or Passbolt in a future iteration.
5. **Saved response examples (Postman parity):**
   - View imported saved examples (status, headers, body, original request snapshot) alongside any request.
   - Save any live response as a new named example on the active request, and compare a live response side-by-side / inline-diff against a saved example or the previous response.
6. **Fast, reliable HTTP & lightweight response inspection:**
   - Rust-backed HTTP execution with in-flight **Cancel** support, automatic gzip/deflate/brotli decompression, `multipart/form-data` (including file uploads from local paths), `urlencoded`, `raw`, and `graphql` bodies.
   - Keep the 2-DOM-node `<pre>` response viewer (fast even at the 2 MB safety cap), adding in-response search (`⌘F` when response is focused), wrap/pretty/raw toggle, Copy body, **Copy as cURL**, and **Extract value to environment variable** (pick a JSON path or highlighted value and write it into the active environment without needing a JS script runtime).

---

## Non-Goals (v1)

- **Postman JavaScript script execution (`pm.*` sandbox):** Not executed in v1 to keep startup instant and RAM minimal. Imported `prerequest` / `test` scripts are preserved verbatim in the request/folder/collection JSON file for future use.
- **Live Passbolt integration:** v1 stores environments locally; Passbolt integration will plug into the `EnvironmentStore` seam in a follow-up phase.
- **Built-in git commit/push UI:** Users manage commits/pushes via Panguyuban's Spaces terminal or their git client; Requests only reads/writes clean diff-friendly files in the configured folder and provides a **Reload** action.
- **Non-HTTP protocols & enterprise extras:** No WebSockets, gRPC, SSE, mock servers, monitors, collection runner, cloud sync, or Postman export in v1.

---

## Anti-Goals

- **No secrets in git:** Environment values must never be written into the collections folder on disk, and resolved `{{variable}}` values must never overwrite template placeholders in saved request files.
- **No Electron-class RAM/DOM bloat:** Do not add Monaco, CodeMirror, or per-line syntax DOM node trees that lag on multi-megabyte JSON responses.
- **No destructive Postman import:** Never flatten folders, never bake static variable values over `{{var}}` placeholders, and never drop saved response examples or raw script metadata.
- **No accidental production mutations:** Sending `POST`, `PUT`, `PATCH`, or `DELETE` while a Protected/Production environment is active must prompt for explicit confirmation (with the resolved host/URL shown clearly).

---

## Constraints

- **Stack:** Tauri 2 + Rust (`apps/panguyuban-desktop/src-tauri/src/`), React 18 + TypeScript (`apps/panguyuban-desktop/src/`), persisted app metadata in Panguyuban's existing SQLite `app_data` store (`SqliteStore`) via `check_app_data_key`.
- **Dependencies:** Keep dependencies minimal. Only enable existing `reqwest` features (`multipart`, `gzip`, `deflate`, `brotli`) in `apps/panguyuban-desktop/src-tauri/Cargo.toml`; no new npm editor libraries.
- **Browser-preview fallback:** Existing `api.ts` supports running the frontend outside Tauri (`window.__TAURI_INTERNALS__` absent); new Tauri invocations must degrade cleanly to in-memory / `localStorage` fallbacks so `npm run dev` / `npm run build` keep working.
- **Existing app styling:** Reuse Panguyuban's CSS tokens (`tokens.css`), `.tabbar`, `.req-*` classes, and two-pane layout patterns from `Spaces` / `Bots` / `Roster`.

---

## Decisions Made by the User

- Keep Postman's familiar folder/collection/request workflow, just fast and light.
- Replace the flat tab-dump import with real nested collections and folders.
- Support importing full Postman exports, including saved response examples (`item.response[]`) and everything else inside the collection.
- Store all collections in one big local folder suitable for syncing via a single GitHub repository.
- Keep environments out of git for security; for v1 store environments in local storage, keeping the design open for Passbolt later.

---

## On-Disk Git Folder Format (Author's Call)

### Workspace Root
- **Workspace root selection (Author's Call):** Configured in the Requests sidebar header via a `~`-expandable path input plus a **"Browse…"** button backed by a lightweight Rust `pick_local_path(kind: "file" | "folder")` command (using macOS `osascript` native dialog, falling back to manual path input on other OSes—zero new Cargo dependencies) and an **"Open in Finder"** button.
- Default path if unset: `~/Documents/Panguyuban/Requests` (consistent with `~/Documents/Panguyuban` used by Prototypes), created on first write.
- Stored in SQLite `app_data` under a new whitelisted key `"requests_meta"` (holds `{ workspaceDir, activeEnvironmentId, openTabRefs, sidebarWidth, collapsedIds }`).

### Directory Layout (One File Per Request — Git-Diff Friendly)
Using one JSON file per request (similar to Bruno's one-file-per-request model, but standard pretty-printed JSON with 2-space indent and trailing newline) ensures editing one endpoint produces a clean single-file diff with minimal merge conflicts in a shared GitHub repo:

```text
<workspaceDir>/
  <collection-slug>/
    _collection.json
    <folder-slug>/
      _folder.json
      <nested-folder-slug>/
        _folder.json
        <request-slug>.json
      <request-slug>.json
    <request-slug>.json
```

**Rules:**
- Slugs are derived from display names (`lowercase-kebab-case`, ASCII alphanumeric + `-`, truncated to 64 chars); collisions append `-2`, `-3`, etc.
- `_collection.json` and `_folder.json` store display `name`, `id` (UUID), optional `description`, `auth`, `variables` (collection level), optional preserved `scripts`, and `order: string[]` (ordered child IDs so sidebar order stays deterministic across machines).
- Files on disk that are not listed in `order` (e.g., added by a teammate via `git pull`) are automatically discovered and appended alphabetically when scanning the folder.
- Hidden files/folders (starting with `.` such as `.git`, `.DS_Store`) and non-`.json` files are ignored during scanning.
- Renaming a collection/folder/request updates `name` inside its JSON file without forcing a risky directory move (or optionally renames the slug on disk if safe; **author's call:** keep `name` in JSON and leave filename stable after creation to avoid noisy git renames, while newly created/imported items get readable slug filenames).

---

## Data Model (Author's Call)

### Collections, Folders, Requests & Saved Examples (Stored in Git Folder)

```ts
export interface KeyValueRow {
  key: string;
  value: string;
  enabled: boolean;
  description?: string;
}

export interface FormDataRow {
  key: string;
  value: string;               // Text value or local file path when kind === "file"
  kind: "text" | "file";
  enabled: boolean;
  description?: string;
}

export type AuthConfig =
  | { type: "inherit" }
  | { type: "none" }
  | { type: "bearer"; token: string }
  | { type: "basic"; username: string; password: string }
  | { type: "apikey"; key: string; value: string; addTo: "header" | "query" };

export type BodyConfig =
  | { mode: "none" }
  | { mode: "raw"; language: "json" | "xml" | "text"; raw: string }
  | { mode: "urlencoded"; rows: KeyValueRow[] }
  | { mode: "formdata"; rows: FormDataRow[] }
  | { mode: "graphql"; query: string; variables: string };

export interface PreservedScripts {
  prerequest?: string[];       // Raw lines from Postman event[listen="prerequest"]
  test?: string[];             // Raw lines from Postman event[listen="test"]
}

export interface SavedExample {
  id: string;
  name: string;
  originalRequest?: {
    method: string;
    url: string;
    headers: KeyValueRow[];
    body?: string;
  };
  status: number;
  statusText: string;
  headers: KeyValueRow[];
  body: string;
}

export interface RequestFile {
  schemaVersion: 1;
  id: string;
  name: string;
  description?: string;
  method: string;
  url: string;                 // Keeps {{var}} and :pathParam placeholders intact
  params: KeyValueRow[];       // Query parameters
  pathParams?: KeyValueRow[];  // Path variables (:id) from Postman url.variable[]
  headers: KeyValueRow[];
  auth: AuthConfig;
  body: BodyConfig;
  examples: SavedExample[];
  scripts?: PreservedScripts;
}

export interface FolderMeta {
  schemaVersion: 1;
  id: string;
  name: string;
  description?: string;
  auth: AuthConfig;
  order: string[];             // Child folder/request IDs
  scripts?: PreservedScripts;
}

export interface CollectionMeta {
  schemaVersion: 1;
  id: string;
  name: string;
  description?: string;
  auth: AuthConfig;
  variables: KeyValueRow[];    // Collection-scoped non-secret defaults
  order: string[];             // Child folder/request IDs
  scripts?: PreservedScripts;
}
```

### Environments (Stored Locally — Never in Git Folder)

Persisted locally via a clean `EnvironmentStore` abstraction (v1 backed by SQLite `app_data` key `"requests_envs"`, with `localStorage` fallback when running outside Tauri; never touches `workspaceDir`):

```ts
export interface EnvVariable {
  key: string;
  value: string;
  enabled: boolean;
  secret: boolean;             // Masked in UI (••••) with reveal toggle
}

export interface EnvironmentConfig {
  id: string;
  name: string;
  color: "none" | "green" | "blue" | "amber" | "red";
  isProtected: boolean;        // Prompts confirmation on non-GET/HEAD requests
  variables: EnvVariable[];
}

export interface EnvironmentsDoc {
  schemaVersion: 1;
  activeId: string | null;     // null = "No Environment"
  globals: EnvVariable[];
  environments: EnvironmentConfig[];
}
```

**Passbolt-ready seam (Author's Call):**
- Frontend reads/writes environments strictly through an `EnvironmentStore` interface (`load()`, `save(doc)`, `providerName()`).
- v1 ships `LocalEnvironmentStore` (SQLite `app_data` / `localStorage` fallback).
- Adding Passbolt or OS Keychain later only adds a new `EnvironmentStore` implementation (e.g., merging local non-secret metadata with Passbolt secret values) without touching collection files, variable resolution, or the request editor.

### Open Tabs, Unsaved Edits & External Git Conflicts (Author's Call)
- Open tab references (`openTabRefs`) persist across launches in `requests_meta`, while unsaved scratch tabs persist in the existing `"requests"` `app_data` key.
- Each open tab is either:
  - **Linked to a saved request** (`requestId`, `relPath`, `diskHash`, dirty flag): edits stay in memory until explicit **Save (`⌘S`)** so debugging tweaks never dirty `git status` accidentally. Closing a dirty tab prompts to **Save / Discard**.
  - **Scratch request** (no `relPath`; can be promoted to a collection/folder via **"Save to collection…"**).
- **Optimistic conflict detection on external `git pull` / branch switches:**
  - `requests_read_item` returns `{ item, hash }` (content hash of the file on disk).
  - `requests_write_item` accepts `expectedHash?: string`; if the file changed or disappeared on disk since it was loaded, it returns a conflict error and the UI prompts **Overwrite disk** or **Reload from disk**.
  - Clicking **Reload** refreshes clean open tabs silently from disk, while dirty open tabs keep their in-memory edits and display a non-blocking banner (*"Changed on disk — Reload or Overwrite on save"*).

### Secret Hygiene for Saved Examples & Literal Auth (Author's Call)
- When saving a live response via **Save as example** into `<request-slug>.json` (inside the git folder):
  - `originalRequest` always stores the **unexpanded `{{var}}` template** (excluding injected `AuthConfig` headers), never expanded environment values.
  - Before saving, a preview dialog lets the user name/edit the example and automatically redacts any active `secret: true` environment values, `Authorization`, or `Set-Cookie` headers found in the captured response (replacing matches with `[REDACTED]`), warning clearly if the response came from a Protected environment.
- When an imported Postman collection or manual edit puts a literal non-`{{var}}` credential inside `AuthConfig` (`bearer.token`, `basic.password`, `apikey.value`), Panguyuban keeps it intact (non-destructive) and displays a subtle inline warning badge (*"Literal credential — consider moving to an environment `{{var}}`"*).

---

## Variable Resolution & Auth Inheritance

### Variable Resolution Order (Highest → Lowest Precedence)
1. **Active Environment variables** (enabled rows in `environments[activeId]`)
2. **Collection variables** (enabled rows on the request's owning collection, if saved in a collection)
3. **Global variables** (enabled rows in `globals`)

- Syntax: `{{varName}}` (allowing `[\w.-]+`, trimmed whitespace inside braces) plus Postman-style path variables `:paramName` in URL path segments resolved from enabled `pathParams` rows (after `{{varName}}` substitution, URI-encoded).
- Applied **at send time only** across: URL, path params, query params (keys & values), headers (keys & values), auth fields, raw/urlencoded/formdata(text & file path)/graphql bodies.
- For `formdata` file rows (`kind: "file"`), `value` supports `{{varName}}` and leading `~` expansion at send time so git-committed collections can stay portable across machines (and users can pick a file via the `pick_local_path` **"Browse…"** button or type a path directly).
- Unresolved `{{varName}}` tokens remain visible and are highlighted as a warning in the URL preview so typos stand out before hitting Send.
- **Resolved URL preview:** A compact secondary line under (or popover on hover of) the URL input displays the live resolved URL with secret variables redacted as `•••` (with click-to-reveal).

### Auth Inheritance
- A request with `auth.type === "inherit"` walks up its parent folders to the collection root until it finds a non-`inherit` auth config (defaulting to `none`).
- The Auth tab clearly displays the effective inherited source (e.g., *"Inheriting Bearer token from `Payments / Auth`"*), with a link to jump to that folder/collection's auth settings.
- Auth is applied at send time (after variable resolution):
  - `bearer` → `Authorization: Bearer <token>` (unless an explicit `Authorization` header is already enabled on the request)
  - `basic` → `Authorization: Basic base64(username:password)`
  - `apikey` → adds header or query param

---

## Postman v2.1 Import Fidelity

Upgrade `apps/panguyuban-desktop/src/postman.ts` (keeping pure TypeScript functions with `.check.mjs` unit tests matching Panguyuban's test pattern):

### Collection Import (`parsePostmanCollection`)
- Accepts Postman Collection v2.1 JSON (and tolerates v2.0 where `url` is a plain string or object).
- Preserves nested folders recursively as `FolderNode` trees (no flattening).
- Extracts:
  - Collection `info.name`, `info.description`, `auth`, `variable[]`, `event[]` (`prerequest`/`test`).
  - Folder `name`, `description`, `auth`, `event[]`.
  - Request `method`, raw `url` (stripped of duplicated query string when `url.query[]` is present so params aren't sent twice, while keeping `{{vars}}` and `:pathParam` segments unexpanded!), `url.query[]` → `params` (preserving disabled rows & descriptions), `url.variable[]` → `pathParams`, `header[]` → `headers`, `auth` (mapping Postman's `[{key, value}]` arrays for `bearer`, `basic`, `apikey`, `noauth`), `body` (`raw`, `urlencoded`, `formdata`, `graphql`), `description`, `event[]`.
  - **Saved examples (`item.response[]`):** Maps each entry to `SavedExample` (`name`, `code` → `status`, `status` → `statusText`, `header[]`, `body`, and `originalRequest` snapshot).
- On import, writes the parsed collection tree straight into `<workspaceDir>/<collection-slug>/...` via the Rust store command, refreshes the sidebar tree, and expands the newly imported collection.
- **Re-import collision handling (Author's Call):** If `<collection-slug>` already exists in `workspaceDir`, prompt the user to choose **Import as copy** (`<collection-slug>-2`, safe default) or **Replace existing** (replaces that collection directory atomically and refreshes/marks any open tabs under it). No 3-way merge engine in v1.

### Environment Import (`parsePostmanEnvironment`)
- Accepts `.postman_environment.json` (`{ name, values: [{ key, value, enabled, type }] }`).
- Maps `type === "secret"` → `secret: true`.
- Auto-detects likely production environments by name (`prod`, `production`, `live`) and suggests `color: "red"` + `isProtected: true` (editable by user).
- Adds (or offers to replace if same name exists) in the local `EnvironmentStore` and switches active environment to it.

---

## Rust Backend Architecture

### 1. New Module: `apps/panguyuban-desktop/src-tauri/src/requests_store.rs`
Handles all disk I/O for the git-backed workspace folder (never reading/writing outside the configured root):
- `requests_load_workspace(root: String) -> Result<WorkspaceTree, String>`: Recursively scans `root` (`~`-expanded), returns collections, folders, and lightweight request index entries (`id`, `name`, `method`, `url`, `relPath`, `folderPath`, `exampleCount`) so even 1,000+ requests load in milliseconds without loading all response example bodies into React state up front.
- `requests_read_item(root: String, rel_path: String) -> Result<ReadItemResult, String>`: Reads a single request JSON file (including its `examples[]`) on demand when opened, returning `{ item: RequestFile, hash: String }` for optimistic conflict detection.
- `requests_write_item(root: String, rel_path: String, item: RequestFile, expected_hash: Option<String>, force: bool) -> Result<String, String>`: Writes deterministic 2-space pretty JSON atomically (write temp file + rename) and returns the new content hash. Rejects with a structured conflict error if `expected_hash` does not match the file on disk and `force` is false.
- `requests_write_meta(root: String, rel_path: String, meta: serde_json::Value) -> Result<(), String>`: Writes `_collection.json` or `_folder.json` atomically.
- `requests_create_folder(root: String, parent_rel_path: String, slug: String, meta: serde_json::Value) -> Result<String, String>`: Creates folder + metadata file, resolving slug collisions cleanly.
- `requests_import_collection(root: String, tree: ImportedCollectionPayload, mode: "copy" | "replace") -> Result<String, String>`: Writes an entire imported Postman collection tree cleanly to disk in one command (supporting copy with `-2` suffix or atomic replace when a collection with the same slug exists).
- `requests_delete_path(root: String, rel_path: String) -> Result<(), String>`: Deletes a request file or folder recursively (validating canonical path stays inside `root` to prevent path traversal).
- `requests_move_item(root: String, from_rel_path: String, to_dir_rel_path: String) -> Result<String, String>`: Moves a request file or folder to another folder inside `root`.
- `pick_local_path(kind: String) -> Result<Option<String>, String>`: Lightweight native macOS file/folder picker (`osascript` `choose file` / `choose folder`), returning `Ok(None)` on cancel or unsupported platforms so callers keep manual path input working with zero new crates.

**Path safety:** Every command canonicalizes/validates `rel_path` so `..` or absolute paths can never escape `root`.

### 2. Upgraded Module: `apps/panguyuban-desktop/src-tauri/src/http.rs`
Upgrade `HttpRequest` and `send_http` while keeping backward-compatible defaults:
- **Request cancellation:** Accept an optional `request_id: String`. Maintain a `Mutex<HashMap<String, tokio::task::AbortHandle>>` (or `oneshot` cancel sender) in Tauri managed state, plus a new `cancel_http(request_id: String)` command. When cancelled, the request aborts immediately and returns a clear `"Cancelled"` error.
- **Structured body support:**
  - `BodyPayload::None`
  - `BodyPayload::Raw { text: String }`
  - `BodyPayload::UrlEncoded { fields: Vec<(String, String)> }`
  - `BodyPayload::Multipart { parts: Vec<MultipartPart> }` where `MultipartPart` is `Text { name, value }` or `File { name, path }` (reads file from disk in Rust using `tokio::fs::read` + `reqwest::multipart::Part::bytes` with filename!).
- **Compression:** Enable `gzip`, `deflate`, `brotli` features on `reqwest` so compressed APIs decode automatically.
- **Timing & size:** Continue returning `status`, `status_text`, `headers`, `body`, `size`, `truncated` (2 MB cap), `elapsed_ms`, plus `final_url` (after redirects).
- **App data keys:** Whitelist `"requests_meta"` and `"requests_envs"` in `check_app_data_key` in `src-tauri/src/lib.rs`.

---

## UI Layout & Fast Interactions (Author's Call)

### Workspace Layout (Three-Zone Workbench, Matching Panguyuban's Aesthetic)
1. **Top Bar (Requests Header & Tabs):**
   - **Left:** Sidebar collapse toggle, open request tabs (showing method badge, name, dirty dot `•` when unsaved, close `×`), `+` new scratch tab.
   - **Right:** Prominent **Environment Switcher** pill/dropdown (colored dot + active env name; red badge + shield icon when `isProtected` is true), **Manage Envs** button (opens slide-over/modal editor), and **Import** menu (`Import Postman Collection`, `Import Postman Environment`).
2. **Collapsible Left Sidebar (Collections & Folder-First Search):**
   - **Workspace bar:** Shows current git folder basename (`~`-shortened tooltip), **Reload from disk** button, **Open in Finder** button, and folder path settings popover.
   - **Filter / Search bar:** Instant filter input (shortcut `/` or `⌘K` opens quick-jump modal).
     - **Folder-first ranking:** Typing a query (e.g., `auth` or `payments`) highlights matching folders first and auto-expands them to reveal their child requests; typing two terms (e.g., `auth login`) narrows folder + request together.
     - Arrow keys + `Enter` jump straight into a request without touching the mouse.
   - **Tree view:** Collections → Folders → Requests (with method pill and subtle example count badge when `examples.length > 0`). Inline hover actions (`+ Request`, `+ Folder`, `Rename`, `Duplicate`, `Delete`). Clicking a folder/collection lets you edit its inherited Auth, description, or Collection Variables in a lightweight inspector or inline panel.
3. **Main Split Stage (Request Editor + Response Viewer):**
   - **Protected Environment Banner:** When `isProtected` is active, a crisp subtle colored top stripe/pill warns `"Protected environment: Production"` right above the URL bar.
   - **URL Bar:** Method selector, URL input (highlighting `{{var}}` tokens), **Send** (`⌘↵`) / **Cancel** button, **Save** (`⌘S`) button (or **Save to…** for scratch tabs), and **`⋯` Quick Actions** (**Copy as cURL**, **Duplicate**).
   - **Resolved URL Preview Strip:** Thin muted line directly beneath the URL bar whenever `{{...}}` is present, showing the resolved target (secrets masked, unresolved variables flagged in warning color).
   - **Request Sub-tabs:** `Params` | `Auth` | `Headers` | `Body` | `Examples (N)` | `Docs` (shows description & preserved scripts indicator if any).
     - `Body` supports `none`, `raw` (JSON / XML / Text with **Format JSON** button), `x-www-form-urlencoded`, `form-data` (text/file rows), and `GraphQL` (query + variables JSON).
     - `Examples` lists all saved examples for the request; clicking one displays its status, headers, and formatted body, with **"Compare with last response"** and **"Delete"** actions.
   - **Response Pane (Bottom or Side-by-Side Toggle):**
     - Status pill (`200 OK`), elapsed time, payload size, truncation note if >2 MB.
     - Action strip: **Search (`⌘F`)** bar (counts matches, Next/Prev jump without inflating DOM), **Pretty / Raw** toggle, **Copy**, **Save as example**, **Extract to env var** (popover/picker for JSON key path → target env variable), and **Diff** toggle (compare against previous response or a chosen saved example).
     - Response sub-tabs: `Body` (2-DOM-node `<pre>` gutter + body), `Headers (N)`.

---

## Migration & Backward Compatibility

- Existing saved drafts in SQLite `app_data["requests"]` remain readable and load as open **Scratch tabs** on first launch after the upgrade—no existing work is lost.
- Existing unit tests (`cargo test` in `apps/panguyuban-desktop/src-tauri` and `.check.mjs` tests in `apps/panguyuban-desktop/src/`) must continue passing, with new unit tests for `postman.ts` (nested folders, auth, body modes, saved examples, environment JSON), variable resolution, folder-first search ranking, `requests_store.rs` (disk round-trip, path traversal protection, slug collision), and `http.rs` (multipart, cancellation, gzip).

---

## What's Left to the Builder

- Exact CSS layout proportions, responsive horizontal vs. vertical split preference between Request and Response panes, and drag-resize handles.
- Exact implementation of the lightweight response diff view (line-based diff of pretty-printed bodies).
- Exact keyboard shortcut bindings beyond `⌘↵` (Send), `⌘S` (Save), `⌘K` (Quick-jump search), and `⌘F` (Response search).
- Whether `curl` export uses single-quoted POSIX shell escaping and how `formdata` files map to `-F key=@path`.
- Concrete Rust struct field naming (`#[serde(rename_all = "camelCase")]`) between `requests_store.rs` and TypeScript interfaces.
