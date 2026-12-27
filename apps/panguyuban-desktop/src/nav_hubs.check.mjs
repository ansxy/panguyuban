import assert from "node:assert/strict";
import { hubForSection, landingSection, resolveHubTarget, visibleHubs } from "./nav_hubs.ts";
import { presetFeaturesForMode } from "./workspace_mode.ts";

// Developer mode with all features on: 6 hubs, in activity-bar order after Terminals.
const devHubs = visibleHubs("developer", presetFeaturesForMode("developer"));
assert.deepEqual(
  devHubs.map((h) => h.key),
  ["agents", "work", "overview", "studio", "toolbox", "knowledge"]
);
assert.deepEqual(
  devHubs.map((h) => h.label),
  ["Agents", "Work", "Today", "Studio", "Toolbox", "Knowledge"]
);
assert.deepEqual(
  devHubs.find((h) => h.key === "work")?.tabs.map((t) => t.section),
  ["tickets", "git"]
);
assert.deepEqual(
  devHubs.find((h) => h.key === "agents")?.tabs.map((t) => t.section),
  ["agents", "bots", "memory"]
);
assert.deepEqual(
  devHubs.find((h) => h.key === "studio")?.tabs.map((t) => t.section),
  ["builder", "design"]
);
assert.deepEqual(
  devHubs.find((h) => h.key === "toolbox")?.tabs.map((t) => t.section),
  ["runtime", "requests", "servicemap", "tools"]
);

// Non-developer mode hides Agents hub and collapses single-tab hubs to their leaf label.
const nonDevHubs = visibleHubs("non-developer", presetFeaturesForMode("non-developer"));
assert.deepEqual(
  nonDevHubs.map((h) => ({ key: h.key, label: h.label, count: h.tabs.length })),
  [
    { key: "work", label: "Tickets", count: 1 },
    { key: "overview", label: "Today", count: 1 },
    { key: "studio", label: "Studio", count: 2 },
    { key: "toolbox", label: "Utilities", count: 1 },
    { key: "knowledge", label: "Knowledge", count: 1 },
  ]
);

// Disabling features hides empty hubs and collapses single-tab hubs cleanly.
const minimalFeatures = {
  ...presetFeaturesForMode("developer"),
  prs: false,
  knowledge: false,
  prototypes: false,
  design: false,
  runtime: false,
  requests: false,
  servicemap: false,
  tools: false,
};
const minimalHubs = visibleHubs("developer", minimalFeatures);
assert.deepEqual(
  minimalHubs.map((h) => ({ key: h.key, label: h.label })),
  [
    { key: "agents", label: "Agents" },
    { key: "work", label: "Tickets" },
    { key: "overview", label: "Today" },
  ]
);

// hubForSection resolves every leaf section and returns null for terminal / settings.
assert.equal(hubForSection("tickets"), "work");
assert.equal(hubForSection("git"), "work");
assert.equal(hubForSection("knowledge"), "knowledge");
assert.equal(hubForSection("agents"), "agents");
assert.equal(hubForSection("bots"), "agents");
assert.equal(hubForSection("memory"), "agents");
assert.equal(hubForSection("builder"), "studio");
assert.equal(hubForSection("design"), "studio");
assert.equal(hubForSection("runtime"), "toolbox");
assert.equal(hubForSection("requests"), "toolbox");
assert.equal(hubForSection("servicemap"), "toolbox");
assert.equal(hubForSection("tools"), "toolbox");
assert.equal(hubForSection("terminal"), null);
assert.equal(hubForSection("settings"), null);

// resolveHubTarget remembers last visited tab if still visible, else falls back to first.
const agentsHub = devHubs.find((h) => h.key === "agents");
assert.ok(agentsHub);
assert.equal(resolveHubTarget(agentsHub, {}), "agents");
assert.equal(resolveHubTarget(agentsHub, { agents: "bots" }), "bots");
assert.equal(resolveHubTarget(agentsHub, { agents: "tickets" }), "agents");

// Terminal first: Developer mode opens on the terminals; non-developers (no shell) on Today.
assert.equal(landingSection("developer"), "terminal");
assert.equal(landingSection("non-developer"), "overview");

console.log("nav_hubs.check.mjs passed");
