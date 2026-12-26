# Service Map Design

Date: 2026-12-27
Status: approved 2026-12-27

## Intent & Why

A folder full of microservices hides how they connect. The **Service map** page
scans a work folder, draws every project with arrows to the projects it talks
to, and lets you search all of them by function, endpoint or event topic.

It is for anyone with the app and the repos cloned, whatever their code
conventions. When the scan cannot work something out, the user maps it.

## What it looks like

```
Toolbox > Service map
[~/work v] [Rescan]   [Search function, endpoint, topic...]   [x] HTTP  [x] Events

  web-dashboard ---> orders ---> customers      | orders -> customers        2 calls
                        :                       | GET /v1/internal/customer/:id
                        :..> notifications      |   getCustomer   orders/src/...ts:42
                                                | GET /v1/internal/address/:id
  orders - - > [PAYMENTS_BASE_URL]              |   getAddress    orders/src/...ts:57

Unmapped (1):  PAYMENTS_BASE_URL   [Project v] [External] [Ignore]
```

- Solid arrow: HTTP, caller to callee. Dotted arrow: event, publisher to
  subscriber. Dashed box: a system outside the folder.
- Click an arrow: the calls or topics behind it, each opening its file and line.
- Click a project: its endpoints, topics, callers and callees; the rest dims.
- Search: results grouped by project, with matching projects highlighted. Picking
  an endpoint shows who calls it. Picking a topic shows who publishes and who
  subscribes. Picking a function shows the calls and events inside it.

## Goals

1. Choose a folder and get a useful map without writing any mapping.
2. Search functions, endpoints and topics across every project.
3. Fix or extend the map from the page, with no app change.
4. Share a mapping by copying or committing one file.

## Non-goals (v1)

- A hosted version. The scan result is plain JSON, so one can be added later.
- Function-to-function call chains inside a project.
- Live traffic, latency or error rates.
- Watching files. Rescan is a button.

## Anti-goals

- **No secrets read.** `.env*` files are never opened. Only variable *names*
  found in source code are used.
- **Nothing leaves the laptop.** The scan makes no network calls.
- **No guessed arrows.** What cannot be resolved is listed as unmapped.
- **No house conventions in this repo.** They belong in the user's mapping file.

## Approaches

| | Trade-off |
|---|---|
| **1. Page in Panguyuban (picked)** | No hosting, and each user maps their own folder. Needs the app and cloned repos. |
| 2. Hosted static site | Opens from a link. Needs hosting, login and a job that reads every repo, and personal mapping is awkward. |

For reading code, ast-grep was chosen over the TypeScript compiler API and over
regex: its patterns look like the code they match, so users can write their own,
and it covers Go and Python too.

## The mapping file

`<work folder>/.panguyuban/service-map.json`, edited on the page or by hand:

```json
{
  "names": { "NOTIF_URL": "notifications", "PAYMENTS_BASE_URL": "external:Payments" },
  "patterns": [
    { "kind": "prefix",    "match": "super({ path: $PATH, $$$ })" },
    { "kind": "endpoint",  "match": "this.addRoute($METHOD, $PATH, $$$)" },
    { "kind": "target",    "match": "super(process.env.$TARGET, $$$)" },
    { "kind": "call",      "match": "this.call($PATH, $$$)" },
    { "kind": "publish",   "match": "this.event.publishMessage(TOPICS.$TOPIC, $$$)" },
    { "kind": "subscribe", "match": "super({ topic: TOPICS.$TOPIC, $$$ })" }
  ],
  "links": [{ "from": "web-dashboard", "to": "orders", "note": "through the proxy" }],
  "ignore": ["old-prototype"]
}
```

- **names:** a base-URL variable to a project, `external:<label>` or `ignore`.
- **patterns:** `kind` says what a match means, and the `$NAME` holes say which
  part is the path, method, target or topic. A trailing `, $$$` also matches when
  nothing follows. Optional `lang`: TypeScript and JavaScript by default, or `go`,
  `python`. Optional `method` for patterns that imply one. The page has a **Test** button that
  shows match count and first matches before saving.
- **links:** arrows drawn by hand, marked as manual on the map.
- **ignore:** folders to leave out.

Built-in patterns cover Express-style routes, NestJS decorators, and `fetch` and
`axios` calls. User patterns add to them.

## How the scan resolves things

1. **Projects:** each direct subfolder with a manifest (`package.json`, `go.mod`,
   `pyproject.toml`, `Cargo.toml`). Git worktrees (`.git` is a file) are skipped
   as duplicates. `.gitignore` is respected; tests, `dist` and `.d.ts` are skipped.
2. **Call to project:** a call belongs to the `target` in the call itself, its
   class or its file, when there is exactly one. Otherwise it is counted as having
   no known target. The
   variable is looked up in `names`, then matched to a folder by name
   (`ORDERS_URL`, `ORDERS_BASE_URL` to `orders`). Otherwise it is unmapped, and
   drawn as a dashed box.
3. **Call to endpoint:** query strings are dropped and `${...}` and `:id` become
   the same placeholder. Within the target project, the endpoint with the longest
   matching path ending wins, with the HTTP method breaking ties. If several still
   fit, all are listed. This avoids modelling each framework's version prefix.
4. **Constants:** a path or topic given as a constant is looked up in the same
   project, then in the whole folder, since shared packages often hold them. It is
   used only if one value is found. Otherwise the constant's name is shown.
5. **Events:** publisher and subscriber are joined by topic value, or by constant
   name when the value is not found.

## Where it goes in the app

- `src-tauri/src/service_map.rs`: walk, match, resolve, and read or write the
  mapping file. Commands: scan, test a pattern, save the mapping. Runs in
  `spawn_blocking`.
- `src/ServiceMap.tsx`: the page. `src/service_map_logic.ts`: search and filters.
- A developer-only **Service map** tab in the Toolbox hub, with its own feature
  switch, next to Requests.
- What the scan read is kept in app data and combined with the mapping on load, so
  the page opens, and name or link edits apply, without rescanning.
- A row opens in VS Code at its line when installed, else in the default app.
- New dependencies: `ast-grep-core` and `ast-grep-language` (JavaScript,
  TypeScript, Go and Python parsers only), `ignore`, and `cytoscape`, loaded only
  when the page opens.

## Errors

- A broken mapping file: show the parse error, scan with built-ins only, and never
  overwrite the file.
- An invalid pattern: flag that pattern and run the others.
- An unreadable file: skip it and show the skipped count.

## Checks

- Rust test on a fixture of three small projects (orders, customers,
  notifications): one HTTP arrow, one event arrow, one unmapped variable, one
  skipped worktree, and an ambiguous endpoint that lists both candidates.
- `service_map.check.mjs` for search and filters.
- `nav_hubs.check.mjs` updated for the new tab.
- A run on a real work folder, comparing ten arrows with the code by hand.

## Left to the builder

Map layout algorithm, colours within the existing tokens, exact built-in pattern
list, and the shape of the scan result.
