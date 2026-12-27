import assert from "node:assert/strict";
import { searchMap, visibleEdges, related, spread, needsRescan, externalName } from "./service_map_logic.ts";

const loc = (project, file, line, fn = null) => ({ project, file, line, function: fn });
const map = {
  root: "/work",
  scannedAt: 1,
  projects: ["customers", "orders", "web-dashboard"],
  endpoints: [
    { method: "GET", path: "/internal/customer/:id", loc: loc("customers", "src/c.controller.ts", 10, "find") },
    { method: "POST", path: "/orders", loc: loc("orders", "src/o.controller.ts", 5, "create") },
  ],
  calls: [
    { method: "GET", path: "/internal/customer/:p", to: "customers", endpoints: [0], loc: loc("orders", "src/client.ts", 7, "getCustomer") },
    { method: "POST", path: "/orders", to: "orders", endpoints: [1], loc: loc("web-dashboard", "src/api.ts", 3, "submit") },
  ],
  events: [
    { kind: "publish", topic: "ORDER_PAID", loc: loc("orders", "src/pay.ts", 9, "pay") },
    { kind: "subscribe", topic: "ORDER_PAID", loc: loc("customers", "src/sub.ts", 4, "onPaid") },
    { kind: "publish", topic: "TOPICS.ORDER_SHIPPED", loc: loc("orders", "src/ship.ts", 2, "ship") },
  ],
  functions: [
    { name: "getCustomer", loc: loc("orders", "src/client.ts", 6) },
    { name: "customer", loc: loc("customers", "src/x.ts", 1) },
    { name: "customerList", loc: loc("customers", "src/x.ts", 2) },
    { name: "myCustomer", loc: loc("customers", "src/x.ts", 3) },
  ],
  edges: [
    { from: "orders", to: "customers", kind: "http", count: 1, note: null },
    { from: "web-dashboard", to: "orders", kind: "http", count: 1, note: null },
    { from: "orders", to: "customers", kind: "event", count: 1, note: null },
    { from: "web-dashboard", to: "customers", kind: "manual", count: 1, note: "n" },
  ],
  unmapped: [],
  unresolvedCalls: {},
  unresolvedEvents: {},
  skippedFiles: 0,
  patternErrors: [],
  mappingError: null,
};

const labels = (q) => searchMap(map, q).flatMap((g) => g.hits.map((h) => h.label));

// every word, any case and order
assert.ok(labels("cust get").includes("getCustomer"));
assert.ok(labels("CUST GET").includes("GET /internal/customer/:id"));
assert.ok(!labels("cust get").includes("customer"));

// URL path
assert.ok(labels("/v1/internal/customer/8812").includes("GET /internal/customer/:id"));
assert.ok(labels("/internal/customer/8812?x=1").includes("GET /internal/customer/:id"));
assert.ok(!labels("/v1/orders/5").includes("POST /orders"));
assert.ok(labels("/internal/customer").includes("GET /internal/customer/:id"));
// a whole URL, or one with its method, as copied from a log
assert.ok(labels("https://api.example.com/v1/internal/customer/8812?x=1").includes("GET /internal/customer/:id"));
assert.ok(labels("GET /v1/internal/customer/8812").includes("GET /internal/customer/:id"));
assert.ok(labels("http://localhost:3000/orders").includes("POST /orders"));
assert.ok(!labels("DELETE /v1/internal/customer/8812").includes("GET /internal/customer/:id"));
assert.ok(labels("post /orders").includes("POST /orders"));
// params alone never match
assert.deepEqual(labels("/a/b").filter((l) => l.includes("/")), []);

// topic constant stays findable by its bare name
assert.ok(labels("ORDER_SHIPPED").includes("TOPICS.ORDER_SHIPPED"));

// ranking: exact, prefix, middle
const g = searchMap(map, "customer").find((x) => x.project === "customers");
assert.deepEqual(g.hits.filter((h) => h.kind === "function").map((h) => h.label), ["customer", "customerList", "myCustomer"]);

// empty, odd, many
assert.deepEqual(searchMap(map, ""), []);
assert.deepEqual(searchMap(map, "   "), []);
assert.doesNotThrow(() => searchMap(map, "("));
const big = { ...map, functions: Array.from({ length: 300 }, (_, i) => ({ name: `fn${i}`, loc: loc("orders", "a.ts", i + 1) })) };
assert.equal(searchMap(big, "fn").flatMap((g) => g.hits).length, 200);

// edges
assert.equal(visibleEdges(map, { http: true, events: true }).length, 4);
assert.deepEqual(visibleEdges(map, { http: true, events: false }).map((e) => e.kind), ["http", "http", "manual"]);
assert.deepEqual(visibleEdges(map, { http: false, events: true }).map((e) => e.kind), ["event"]);

// related
let r = related(map, { kind: "endpoint", index: 0 });
assert.deepEqual([...r.projects].sort(), ["customers", "orders"]);
assert.deepEqual(r.rows.map((x) => x.group), ["Defined in", "Called by"]);
assert.deepEqual(r.rows[0].loc, map.endpoints[0].loc);
assert.equal(r.rows[1].label, "getCustomer");
r = related(map, { kind: "topic", topic: "ORDER_PAID" });
assert.deepEqual([...new Set(r.rows.map((x) => x.group))].sort(), ["Publishes", "Subscribes"]);
r = related(map, { kind: "function", index: 0 });
assert.deepEqual(r.rows.map((x) => x.group), ["Defined in", "Calls"]);
assert.deepEqual(r.rows[0].loc, map.functions[0].loc);
assert.equal(r.rows[1].label, "GET /internal/customer/:p");
r = related(map, { kind: "edge", from: "orders", to: "customers", edgeKind: "http" });
assert.deepEqual(r.rows.map((x) => x.group), ["Calls"]);
r = related(map, { kind: "edge", from: "orders", to: "customers", edgeKind: "event" });
assert.deepEqual(r.rows.map((x) => x.group), ["Topics"]);
r = related(map, { kind: "edge", from: "web-dashboard", to: "customers", edgeKind: "manual" });
assert.deepEqual(r.rows, []);
assert.deepEqual([...r.projects].sort(), ["customers", "web-dashboard"]);
r = related(map, { kind: "edge", from: "web-dashboard", to: "orders", edgeKind: "http" });
assert.deepEqual(r.rows.map((x) => x.label), ["POST /orders"]);

// a project: what it calls and where to, and who calls it
r = related(map, { kind: "project", name: "orders" });
const by = (g) => r.rows.filter((x) => x.group === g).map((x) => x.label);
assert.deepEqual(by("Endpoints"), ["POST /orders"]);
assert.deepEqual(by("Calls"), ["GET /internal/customer/:p → customers"]);
assert.deepEqual(by("Called by"), ["web-dashboard: POST /orders"]);
assert.deepEqual(by("Publishes"), ["ORDER_PAID → customers", "TOPICS.ORDER_SHIPPED"]);
r = related(map, { kind: "project", name: "customers" });
assert.deepEqual(by("Subscribes"), ["ORDER_PAID, from orders"]);
assert.deepEqual(by("Manual links"), ["web-dashboard → customers: n"]);
assert.equal(r.rows.find((x) => x.group === "Manual links").loc, null);

// an outside system with only a manual link: its neighbour stays lit
r = related({ ...map, edges: [{ from: "orders", to: "external:Card vault", kind: "manual", count: 1, note: null }] }, { kind: "project", name: "external:Card vault" });
assert.deepEqual([...r.projects].sort(), ["external:Card vault", "orders"]);
assert.deepEqual(r.rows.map((x) => x.label), ["orders → Card vault"]);

// outside systems: the calls that go to them
const outside = {
  ...map,
  calls: [...map.calls, { method: "POST", path: "/charge", to: "var:PAYMENTS_BASE_URL", endpoints: [], loc: loc("orders", "src/pay.ts", 3, "charge") }],
};
r = related(outside, { kind: "project", name: "var:PAYMENTS_BASE_URL" });
assert.deepEqual(r.rows.map((x) => [x.group, x.label]), [["Called by", "orders: POST /charge"]]);
assert.deepEqual([...r.projects].sort(), ["orders", "var:PAYMENTS_BASE_URL"]);

// spread: overlapping boxes separate, deterministic, no division by zero
const stack = Array.from({ length: 40 }, () => ({ x: 5, y: 5, w: 90, h: 14 }));
const placed = spread(stack, 1000, 600);
assert.deepEqual(spread(stack, 1000, 600), placed);
placed.forEach((a, i) =>
  placed.forEach((b, j) => {
    if (j <= i) return;
    const apart = Math.abs(a.x - b.x) >= 90 + 14 - 0.01 || Math.abs(a.y - b.y) >= 14 + 16 - 0.01;
    assert.ok(apart, `boxes ${i} and ${j} overlap`);
  }),
);
assert.deepEqual(spread([], 1000, 600), []);
assert.equal(spread([{ x: 3, y: 4, w: 10, h: 10 }], 1000, 600).length, 1);
const two = spread([{ x: 0, y: 0, w: 50, h: 14 }, { x: 0, y: 0, w: 50, h: 14 }], 800, 400);
assert.ok(two[0].x !== two[1].x || two[0].y !== two[1].y);
for (const p of placed) assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y));

// only patterns and ignored folders change what is read from the code
const mapping = { names: {}, patterns: [], links: [], ignore: [] };
assert.equal(needsRescan(mapping, { ...mapping, names: { ORDERS_URL: "orders" } }), false);
assert.equal(needsRescan(mapping, { ...mapping, links: [{ from: "orders", to: "customers" }] }), false);
assert.equal(needsRescan(mapping, { ...mapping, patterns: [{ kind: "call", match: "send($PATH)" }] }), true);
assert.equal(needsRescan(mapping, { ...mapping, ignore: ["old-prototype"] }), true);

assert.equal(externalName("PAYMENTS_BASE_URL"), "Payments");
assert.equal(externalName("NEXT_PUBLIC_CARD_VAULT_API_URL"), "Card vault");
assert.equal(externalName("API_URL"), "API_URL");

console.log("service_map_logic.check.mjs passed");
