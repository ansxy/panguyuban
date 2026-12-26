# Service Map Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Toolbox page that scans a folder of repos, draws which project calls or notifies which, and searches every function, endpoint and topic.

**Architecture:** Rust does two separate steps. `extract` reads code with ast-grep and is slow, so its result is cached. `resolve` turns that plus the mapping file into the map and is instant, so editing a name or link never rescans. The page is React with a Cytoscape canvas, and its search and filter logic is a pure TypeScript module.

**Tech Stack:** Tauri 2, Rust, `ast-grep-core` and `ast-grep-language` 0.51.4, `ignore` 0.4, React 18, `cytoscape` 3.35.1, Node `assert/strict` checks.

**Spec:** [docs/superpowers/specs/2026-12-27-service-map-design.md](../specs/2026-12-27-service-map-design.md)

## Global Constraints

- Paths below are relative to `apps/panguyuban-desktop/` unless they start with `docs/` or `README.md`.
- Work on branch `feat/service-map`. `src/styles/tokens.css` and `src/theme.ts` hold the user's unfinished edits: never change, stage or stash them. Stage files by name, never `git add -A`.
- This repo is public. Use only neutral names in code, tests, docs and commits: orders, customers, notifications, web-dashboard.
- `.env*` files are never opened. The scan makes no network calls.
- What cannot be resolved is reported, never guessed.
- `ast-grep-language` uses `default-features = false` with only `tree-sitter-javascript`, `tree-sitter-typescript`, `tree-sitter-go` and `tree-sitter-python`.
- Every new call in `src/api.ts` must work without `window.__TAURI_INTERNALS__`, returning empty data, so `npm run dev` still runs.
- Colours come from existing CSS variables only.
- Release builds run detached with `CARGO_BUILD_JOBS=2`. Never quit the running app.

## Known ast-grep behaviour (tested on 0.51.4)

- `foo($A, $$$)` does **not** match `foo(a)`, and `{ path: $P, $$$ }` does not match `{ path: p }`. Compile a second variant with the `, $$$` removed.
- A broken pattern such as `this.call(($PATH` still compiles and matches nothing. Use `Pattern::has_error()` to detect it.
- Patterns are compiled per language, so a TypeScript rule needs `TypeScript`, `Tsx` and `JavaScript` versions.
- About 14,000 files take 15 seconds on one core, so files are shared across threads.

## Review Focus

- **Pasting a real URL into search:** `/v1/internal/order/8812` should find `/internal/order/:id` (Task 3).
- **Picking one repo instead of the parent folder:** the page should say so, not show an empty map (Tasks 2 and 5).
- **Mapping file edited by hand while the page is open:** saving must refuse, not overwrite (Task 1).
- **Catch-all endpoints such as `/:id`:** they must not match every call (Task 2).
- **Minified, huge or non-UTF-8 files:** skipped and counted, never a hang or a failed scan (Task 2).

---

### Task 1: Mapping file and patterns

**Files:**
- Create: `src-tauri/src/service_map.rs`
- Modify: `src-tauri/Cargo.toml`, `src-tauri/src/lib.rs` (`mod service_map;`)
- Modify: `src-tauri/src/requests_store.rs:116,187` (make `fnv1a_hex` and `write_json_atomic` `pub(crate)`)

**Interfaces:**
- Produces (all serde `camelCase`):

```rust
pub enum Kind { Prefix, Endpoint, Target, Call, Publish, Subscribe } // lowercase in JSON
pub enum Lang { Ts, Go, Python }                                     // lowercase; default Ts
pub struct PatternRule { pub kind: Kind, #[serde(rename = "match")] pub pattern: String,
                         pub lang: Lang, pub method: Option<String> }
pub struct ManualLink { pub from: String, pub to: String, pub note: Option<String> }
pub struct Mapping { pub names: BTreeMap<String, String>, pub patterns: Vec<PatternRule>,
                     pub links: Vec<ManualLink>, pub ignore: Vec<String>,
                     #[serde(flatten)] pub extra: serde_json::Map<String, Value> }
pub struct MappingFile { pub mapping: Mapping, pub hash: Option<String>, pub error: Option<String> }

pub fn load_mapping(root: &Path) -> MappingFile;
pub fn save_mapping(root: &Path, mapping: &Mapping, expected_hash: Option<&str>) -> Result<String, String>;
fn compile(rule: &PatternRule, lang: SupportLang) -> Result<Vec<Pattern>, String>;
```

- [ ] **Step 1: Write the failing tests** in `service_map.rs`, using temp folders made the way the `spaces.rs` tests make theirs:
  - `optional_tail`: `super({ path: $PATH, $$$ })` matches both `super({ path: '/a' })` and `super({ path: '/a', version: 2 })`, once each.
  - `broken_pattern_is_an_error`: `this.call(($PATH` returns `Err` containing `this.call(($PATH`.
  - `endpoint_needs_path`: a rule of kind `endpoint` with no `$PATH` returns `Err("An endpoint pattern needs $PATH")`. The same check covers `prefix` and `call` (`$PATH`), `target` (`$TARGET`), and `publish` and `subscribe` (`$TOPIC`).
  - `missing_file_is_empty`: no file gives an empty mapping with `hash: None` and `error: None`.
  - `broken_file_is_kept`: a file containing `{ nope` gives an empty mapping with `error: Some(_)`. `save_mapping` then returns `Err` and the bytes on disk are unchanged.
  - `save_refuses_changed_file`: load, change the file on disk, then save with the old hash. Expect `Err("The mapping file changed on disk. Reload it and try again.")`.
  - `unknown_keys_survive`: a file with `"team": "a"` still has it after load and save.
- [ ] **Step 2: Run them and see them fail.** Run: `cargo test --manifest-path src-tauri/Cargo.toml service_map`. Expected: compile errors for the missing items.
- [ ] **Step 3: Add the crates and implement.** The file is `<root>/.panguyuban/service-map.json`. Every `Mapping` field defaults when absent.
- [ ] **Step 4: Run the tests.** Same command. Expected: PASS.
- [ ] **Step 5: Commit** `feat(service-map): mapping file and code patterns`.

---

### Task 2: Extract and resolve

**Files:**
- Modify: `src-tauri/src/service_map.rs`

**Interfaces:**
- Consumes: Task 1 types and `compile`.
- Produces (serde `camelCase`; `Extracted` also deserializes, for the cache):

```rust
pub struct Loc { pub project: String, pub file: String, pub line: u32, pub function: Option<String> }
pub struct Endpoint { pub method: String, pub path: String, pub loc: Loc }   // method "" = any
pub struct RawCall { pub method: String, pub path: String, pub target: String, pub loc: Loc }
pub struct Event { pub kind: Kind, pub topic: String, pub loc: Loc }
pub struct Function { pub name: String, pub loc: Loc }
pub struct Extracted { pub root: String, pub scanned_at: i64, pub projects: Vec<String>,
  pub endpoints: Vec<Endpoint>, pub calls: Vec<RawCall>, pub events: Vec<Event>, pub functions: Vec<Function>,
  pub unresolved_calls: BTreeMap<String, u32>, pub skipped_files: u32, pub pattern_errors: Vec<String> }

pub struct Call { pub method: String, pub path: String, pub to: String, pub endpoints: Vec<usize>, pub loc: Loc }
pub struct Edge { pub from: String, pub to: String, pub kind: String, pub count: u32, pub note: Option<String> } // http | event | manual
pub struct Unmapped { pub name: String, pub calls: u32, pub projects: Vec<String> }
pub struct ServiceMap { /* root, scanned_at, projects, endpoints, events, functions, unresolved_calls,
  skipped_files, pattern_errors as above */ pub calls: Vec<Call>, pub edges: Vec<Edge>,
  pub unmapped: Vec<Unmapped>, pub mapping_error: Option<String> }

pub fn extract(root: &Path, mapping: &Mapping) -> Result<Extracted, String>;
pub fn resolve(extracted: &Extracted, mapping: &MappingFile) -> ServiceMap;
fn normalize_path(raw: &str) -> Option<String>;
fn match_endpoints(call_path: &str, method: &str, endpoints: &[(usize, &Endpoint)]) -> Vec<usize>;
```

- Node ids in `Call.to` and `Edge`: a project name, `external:<label>`, or `var:<VARIABLE>` when unmapped.

**Rules the tests do not spell out:**
- **Projects:** direct subfolders with `package.json`, `go.mod`, `pyproject.toml` or `Cargo.toml`, minus `mapping.ignore` and folders whose `.git` is a file.
- **Files:** walk with `ignore::WalkBuilder`. Also skip the `SKIP_DIRS` in `spaces.rs` (make it `pub(crate)`), `test`, `tests`, `__tests__`, `*.d.ts`, `*.test.*`, `*.spec.*`, `*.min.*`, and files over 512 KB. Only the size and unreadable cases count in `skipped_files`. Share files across `available_parallelism()` threads with `std::thread::scope`.
- **Built-in patterns:** `@Controller($PATH)` prefix. `@Get`, `@Post`, `@Put`, `@Patch` and `@Delete`, with and without `$PATH`. `$APP.get($PATH, $$$)` and the other methods, only when the receiver's last name ends in `app`, `router`, `server` or `fastify` (any case), the path starts with `/`, and there is a second argument. `fetch($PATH, $$$)`, `axios($PATH, $$$)` and `axios.get($PATH, $$$)` with the other methods as calls. `process.env.$TARGET`, `import.meta.env.$TARGET`, `os.Getenv($TARGET)`, `os.getenv($TARGET)` and `os.environ[$TARGET]` as targets, only for names containing `_URL`, `_HOST` or `_ENDPOINT`.
- **Target of a call:** a variable inside the call itself, else the only one in the enclosing class, else the only one in the file. A user `target` rule that matches in the file replaces the built-in ones there. Otherwise add one to `unresolved_calls` for that project.
- **Method of a call:** `$METHOD`, else the rule's `method`, else a `method: '...'` pair inside the call, else `""`. Stored uppercase.
- **Constants:** collect string values from object literals and enums as dotted names. A constant matches a dotted name that equals it or ends with `.` plus it. Look in the same project first, then the whole folder, and use the value only if exactly one distinct value is found. Otherwise keep the constant's text.
- **Functions:** `function_declaration`, `method_definition`, arrow functions assigned to a name, Go `method_declaration`, and Python `function_definition`. `Loc.function` is the nearest one around the match.

- [ ] **Step 1: Write the failing unit tests:**

```rust
assert_eq!(normalize_path("`/v1/order/${id}?a=1`").as_deref(), Some("/v1/order/:p"));
assert_eq!(normalize_path("`${process.env.CART_URL}/v1/cart/${id}`").as_deref(), Some("/v1/cart/:p"));
assert_eq!(normalize_path("'/order/:id/'").as_deref(), Some("/order/:p"));
assert_eq!(normalize_path("buildPath(id)"), None);
```

  - `longest_ending_wins`: for `/v1/internal/order/:p`, `/internal/order/:p` beats `/order/:p`.
  - `method_breaks_ties`: a `GET` call with GET and POST endpoints on one path returns only the GET one.
  - `ambiguous_lists_all`: two equal endpoints and method `""` return both.
  - `catch_all_never_matches`: endpoints `/:p` and `/` match nothing, because at least one literal segment must match.
  - `literal_beats_placeholder`: `/cards/list` picks `/cards/list` over `/cards/:p`.
- [ ] **Step 2: Write the failing fixture test** `maps_three_projects`, using the six `patterns` from the spec's example and these files:
  - `orders`: `ROUTES = { INTERNAL: '/internal' }`; a controller with `super({ path: ROUTES.INTERNAL })` and `this.addRoute('get', '/order/:id', ...)`; `CustomersClient` with `super(String(process.env.CUSTOMERS_URL))` and `getCustomer` calling `` this.call(`/v1/internal/customer/${id}?full=1`, {}, { method: 'GET' }) ``; `PaymentsClient` with `super(process.env.PAYMENTS_BASE_URL)` and `this.call('/charge')`; and `this.event.publishMessage(TOPICS.ORDER_PAID, payload)`.
  - `customers`: prefix `/internal` and `this.addRoute('get', '/customer/:id', ...)`.
  - `notifications`: `super({ topic: TOPICS.ORDER_PAID })`.
  - `orders-copy`: a copy of `orders` whose `.git` is a file.
  - `orders/src/bad.ts`: bytes `[0xff, 0xfe, 0x00]`. `orders/.env`: `SECRET_URL=http://secret`.

  Assert:
  - `projects == ["customers", "notifications", "orders"]`.
  - The edges are exactly `orders→customers http 1`, `orders→notifications event 1` and `orders→var:PAYMENTS_BASE_URL http 1`.
  - The customer call links to the endpoint `GET /internal/customer/:id` and has `loc.function == Some("getCustomer")`.
  - `unmapped` has only `PAYMENTS_BASE_URL`, `skipped_files == 1`, and the serialized map does not contain `SECRET_URL`.
- [ ] **Step 3: Write the failing `resolve` tests:**
  - Mapping `PAYMENTS_BASE_URL` to `external:Payments` renames the node and empties `unmapped`, without calling `extract` again. Mapping it to `ignore` removes the edge. Mapping it to a project that does not exist leaves it unmapped.
  - A manual link adds an edge of kind `manual`.
  - `NEXT_PUBLIC_ORDERS_API_URL`, `VITE_ORDERS_URL` and `ORDERS_HOST` all resolve to `orders`.
  - `extract` on a folder with no projects returns `Err("No projects found here. Pick the folder that contains your repos.")`.
- [ ] **Step 4: Run and see them fail.** Run: `cargo test --manifest-path src-tauri/Cargo.toml service_map`. Expected: FAIL.
- [ ] **Step 5: Implement `extract` and `resolve`.** `Endpoint.path` is stored for display with its prefix and original parameter names (`/internal/customer/:id`), and normalized only for matching. Event edges join every publisher to every subscriber of a topic, except a project to itself.
- [ ] **Step 6: Run the tests.** Expected: PASS.
- [ ] **Step 7: Commit** `feat(service-map): scan projects and resolve connections`.

---

### Task 3: Commands, API and search logic

**Files:**
- Modify: `src-tauri/src/service_map.rs`, `src-tauri/src/lib.rs` (commands near line 1087, handler list near line 1317)
- Modify: `src-tauri/src/terminal.rs:492` (make `open_os_target` `pub(crate)`)
- Modify: `src-tauri/src/requests_store.rs:679` (prompt becomes `Select a folder`)
- Modify: `src/api.ts`
- Create: `src/service_map_logic.ts`, `src/service_map_logic.check.mjs`

**Interfaces:**
- Consumes: Task 2 functions.
- Produces these commands, each run in `spawn_blocking`:

| Command | `api.ts` function | Returns |
|---|---|---|
| `service_map_load(root)` | `serviceMapLoad` | `ServiceMap \| null`: cached extraction resolved with the current mapping |
| `service_map_scan(root)` | `serviceMapScan` | `ServiceMap`, and writes the cache |
| `service_map_mapping(root)` | `serviceMapMapping` | `MappingFile` |
| `service_map_save_mapping(root, mapping, expected_hash)` | `serviceMapSaveMapping` | new hash |
| `service_map_test_pattern(root, rule)` | `serviceMapTestPattern` | `PatternTest { count, samples: { project, file, line, text }[] }`, first 20 samples |
| `service_map_open(root, project, file, line)` | `serviceMapOpen` | nothing |

- Produces in `service_map_logic.ts`: TypeScript versions of the Rust types, and

```ts
export type HitKind = "project" | "endpoint" | "topic" | "function";
export type Hit = { kind: HitKind; label: string; index: number; loc: Loc | null };
export type Selection = { kind: "project"; name: string } | { kind: "edge"; from: string; to: string }
  | { kind: "endpoint" | "function"; index: number } | { kind: "topic"; topic: string };
export type DetailRow = { group: string; label: string; loc: Loc };
export function searchMap(map: ServiceMap, query: string, limit?: number): { project: string; hits: Hit[] }[]; // limit 200
export function visibleEdges(map: ServiceMap, show: { http: boolean; events: boolean }): Edge[]; // manual follows http
export function related(map: ServiceMap, sel: Selection): { projects: string[]; rows: DetailRow[] };
```

- [ ] **Step 1: Write the failing check** `service_map_logic.check.mjs` with a small hand-written `ServiceMap`:
  - `cust get` finds the function `getCustomer` and the endpoint `GET /internal/customer/:id`: every word must appear, in any case and order.
  - `/v1/internal/customer/8812` finds `GET /internal/customer/:id`.
  - An exact name ranks above a prefix match, which ranks above a match in the middle.
  - An empty or blank query returns `[]`, `(` does not throw, and 300 matches return 200 hits.
  - Turning events off hides only event edges.
  - `related` for the customer endpoint gives projects `customers` and `orders` and one row labelled `getCustomer`. For topic `ORDER_PAID` it gives groups `Publishes` and `Subscribes`. For the function `getCustomer` it gives the call inside it. For an edge it gives that edge's calls or topics only.
- [ ] **Step 2: Run it and see it fail.** Run: `node src/service_map_logic.check.mjs`. Expected: module not found.
- [ ] **Step 3: Implement `service_map_logic.ts`.** Run the check again. Expected: `service_map_logic.check.mjs passed`.
- [ ] **Step 4: Write the failing Rust tests:**
  - `cache_round_trip`: write an `Extracted` to a given cache folder, then read back an equal one. A corrupt or missing cache gives `None`.
  - `open_rejects_escape`: file `../../etc/hosts` returns `Err`.
- [ ] **Step 5: Implement the commands and API functions.** The cache is `<data_local_dir>/panguyuban/service-map/<fnv1a_hex(root)>.json`. `service_map_open` tries `vscode://file<path>:<line>` with the path percent-encoded, then falls back to `terminal::open_target`.
- [ ] **Step 6: Verify.** Run: `cargo test --manifest-path src-tauri/Cargo.toml service_map && npx tsc --noEmit`. Expected: PASS with no type errors.
- [ ] **Step 7: Commit** `feat(service-map): commands, cache and search`.

---

### Task 4: The page: map, search and details

**Files:**
- Create: `src/ServiceMap.tsx`, `src/styles/panel-service-map.css` (import it in `src/main.tsx`)
- Modify: `package.json` and `package-lock.json` (`npm install cytoscape@3.35.1`)
- Modify: `src/nav_hubs.ts`, `src/nav_hubs.check.mjs`, `src/features.ts`, `src/workspace_mode.ts`, `src/ui.tsx` (icon `map`)
- Modify: `src/App.tsx:81,268,792,1855` (lazy import, feature key, mode switch, render)

**Interfaces:**
- Consumes: Task 3 API and logic.
- Produces: section and feature key `servicemap`; `ServiceMapView()`; a `reload()` inside the view that Task 5 calls after a mapping change.

- [ ] **Step 1: Update `nav_hubs.check.mjs` first:** Toolbox tabs are `["runtime", "requests", "servicemap", "tools"]`, `hubForSection("servicemap")` is `"toolbox"`, and `minimalFeatures` gets `servicemap: false`. Run `node src/nav_hubs.check.mjs`. Expected: FAIL.
- [ ] **Step 2: Register the page.** Label `Service map`, developer only. Feature text: `See how the projects in a folder connect.` Run the check again. Expected: PASS.
- [ ] **Step 3: Build the page** to the spec's sketch:
  - The folder is remembered in `localStorage` under `panguyuban.serviceMap.root`. Opening the page loads the cache, or scans if there is none.
  - Results for a folder that is no longer selected are dropped. **Rescan** is disabled and reads `Scanning…` while running.
  - Cytoscape uses `circle`, then `cose` with `randomize: false` and `animate: false`, so the layout is the same each time. HTTP is solid, events dotted, manual links dashed with their note, and nodes outside the folder have dashed borders. Colours are read from CSS variables and read again when `data-theme` changes.
  - Selecting a node or arrow dims everything not in `related().projects`. Escape or a click on the background clears it.
  - Search uses `useDeferredValue`. Results are buttons grouped by project.
  - The side panel lists all projects as buttons when nothing is selected, so the page works without the canvas by keyboard and screen reader.
  - Each detail row shows `file:line` and opens it.
- [ ] **Step 4: Add the empty and error states:**
  - No folder: `Choose the folder that contains your repos.`
  - Scan error: the message with a **Choose folder** button.
  - Below the map, only when not zero: `N files skipped` and `N calls have no known target`, the second listing the projects.
- [ ] **Step 5: Verify.** Run: `npm run build && node src/nav_hubs.check.mjs && node src/service_map_logic.check.mjs`. Expected: all pass, and Cytoscape is in its own chunk, not the main one.
- [ ] **Step 6: Commit** `feat(service-map): map page with search and details`.

---

### Task 5: Mapping from the page

**Files:**
- Create: `src/ServiceMapMapping.tsx`
- Modify: `src/ServiceMap.tsx`, `src/service_map_logic.ts`, `src/service_map_logic.check.mjs`, `src/styles/panel-service-map.css`

**Interfaces:**
- Consumes: `serviceMapMapping`, `serviceMapSaveMapping`, `serviceMapTestPattern`, and `reload()`.
- Produces: `ServiceMapMapping(props: { root: string; map: ServiceMap; onChanged: (rescan: boolean) => void })`, and in the logic module `needsRescan(before: Mapping, after: Mapping): boolean`.

- [ ] **Step 1: Write the failing check:** `needsRescan` is `false` when only `names` or `links` change, and `true` when `patterns` or `ignore` change. Run it. Expected: FAIL.
- [ ] **Step 2: Implement `needsRescan`.** Run it. Expected: PASS.
- [ ] **Step 3: Build the Unmapped bar.** One row per variable with its call count, a project select, **External** (asks for a label, pre-filled from the variable name) and **Ignore**. Each choice saves and reloads without rescanning.
- [ ] **Step 4: Build the Mapping panel,** opened from a **Mapping** button:
  - Names, links and ignored folders: list, add and remove.
  - Patterns: kind, language, pattern text and optional method. **Test** shows the match count and samples. **Save** is disabled while the pattern has an error, and a pattern with no matches can be saved after showing `No matches in this folder.`
  - The mapping file's path, with a button that opens it.
- [ ] **Step 5: Handle problems.** `mappingError` shows the parse error, turns off all saving, and offers **Open file**. A changed-on-disk error offers **Reload**. Each entry in `patternErrors` appears next to its pattern.
- [ ] **Step 6: Verify.** Run: `npm run build && node src/service_map_logic.check.mjs`. Expected: PASS.
- [ ] **Step 7: Commit** `feat(service-map): edit the mapping from the page`.

---

### Task 6: Real folder, docs and install

**Files:**
- Modify: `README.md` (a `#### Service map` part after Requests, and the mapping file under **Where things are stored**)
- Modify: `src-tauri/src/service_map.rs` (an `#[ignore]` test that scans the folder in `SERVICE_MAP_ROOT` and prints counts and time)

- [ ] **Step 1: Run the real scan.** Run: `SERVICE_MAP_ROOT=~/work cargo test --release --manifest-path src-tauri/Cargo.toml service_map::tests::real_folder -- --ignored --nocapture`. Expected: about 14,000 files, faster than the 15-second single-core time. Use a mapping file in that folder with its house patterns, which is never copied into this repo.
- [ ] **Step 2: Check accuracy by hand.** Pick ten arrows across HTTP and events, open the source of each, and record right or wrong. Fix any wrong arrow in the shared rule, with a neutral fixture test for it.
- [ ] **Step 3: Try the page in the running dev app.** Go through folder choice, search, every kind of selection, one unmapped fix, one pattern test, a broken mapping file, and a light and a dark theme.
- [ ] **Step 4: Write the README part,** with neutral examples.
- [ ] **Step 5: Check for company names.** Search the branch diff for the names listed in the project's naming rule. Expected: no matches.
- [ ] **Step 6: Run everything.** Run: `cargo test --manifest-path src-tauri/Cargo.toml && npm run build && for f in src/*.check.mjs; do node "$f" || exit 1; done`. Expected: all pass.
- [ ] **Step 7: Commit** `docs: describe the service map`.
- [ ] **Step 8: Build and install.** Run `CARGO_BUILD_JOBS=2 npm run desktop:build` detached, copy the bundle beside the installed app, swap it in, and keep the old one as a backup. Ask the user to quit and reopen the app.
