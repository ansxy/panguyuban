import assert from "node:assert/strict";
import {
  availableOverviewWidgets,
  defaultOverviewWidgets,
  isFeatureAllowedInMode,
  parseOverviewWidgets,
  parseWorkspaceMode,
  presetFeaturesForMode,
  shouldAutoOnboard,
  visibleOverviewWidgets,
} from "./workspace_mode.ts";

// Mode presets match spec.
assert.deepEqual(presetFeaturesForMode("developer"), {
  tickets: true,
  prs: true,
  knowledge: true,
  agents: true,
  runtime: true,
  meetings: true,
  prototypes: true,
  design: true,
  requests: true,
  memory: true,
  servicemap: true,
  tools: true,
});
assert.deepEqual(presetFeaturesForMode("non-developer"), {
  tickets: true,
  prs: false,
  knowledge: true,
  agents: false,
  runtime: false,
  meetings: true,
  prototypes: true,
  design: true,
  requests: false,
  memory: false,
  servicemap: false,
  tools: true,
});

// Mode feature allowance.
assert.equal(isFeatureAllowedInMode("prs", "non-developer"), false);
assert.equal(isFeatureAllowedInMode("agents", "non-developer"), false);
assert.equal(isFeatureAllowedInMode("runtime", "non-developer"), false);
assert.equal(isFeatureAllowedInMode("requests", "non-developer"), false);
assert.equal(isFeatureAllowedInMode("memory", "non-developer"), false);
assert.equal(isFeatureAllowedInMode("servicemap", "non-developer"), false);
assert.equal(isFeatureAllowedInMode("servicemap", "developer"), true);
assert.equal(isFeatureAllowedInMode("prototypes", "non-developer"), true);
assert.equal(isFeatureAllowedInMode("tickets", "non-developer"), true);
assert.equal(isFeatureAllowedInMode("tools", "non-developer"), true);
assert.equal(isFeatureAllowedInMode("prs", "developer"), true);

// Overview widgets per mode.
assert.deepEqual(
  availableOverviewWidgets("non-developer").map((w) => w.key),
  ["meetings", "bots", "prototypes", "tickets"]
);
assert.deepEqual(
  availableOverviewWidgets("developer").map((w) => w.key),
  ["meetings", "bots", "prototypes", "tickets", "agents", "runtime", "reviewPrs", "mergePrs"]
);

// Visible widgets require mode allowance + feature ON + widget pref ON.
const nonDevFeatures = presetFeaturesForMode("non-developer");
const nonDevPrefs = defaultOverviewWidgets("non-developer");
assert.deepEqual(
  visibleOverviewWidgets("non-developer", nonDevFeatures, nonDevPrefs),
  ["meetings", "bots", "prototypes", "tickets"]
);
// Switching Non-Developer -> Developer using saved non-dev widget defaults shows dev cards immediately.
assert.deepEqual(
  visibleOverviewWidgets("developer", presetFeaturesForMode("developer"), nonDevPrefs),
  ["meetings", "bots", "prototypes", "tickets", "agents", "runtime", "reviewPrs", "mergePrs"]
);
assert.deepEqual(
  visibleOverviewWidgets(
    "non-developer",
    { ...nonDevFeatures, tickets: false },
    { ...nonDevPrefs, prototypes: false, bots: false }
  ),
  ["meetings"]
);
assert.deepEqual(
  visibleOverviewWidgets(
    "non-developer",
    { ...nonDevFeatures, meetings: false, prototypes: false, tickets: false },
    { ...nonDevPrefs, bots: false }
  ),
  []
);

// Existing-user auto-onboarding migration.
assert.equal(
  shouldAutoOnboard({
    onboardedRaw: null,
    hasStoredFeatures: false,
    hasStoredLayout: false,
    hasConfiguredWorkspace: false,
  }),
  false
);
assert.equal(
  shouldAutoOnboard({
    onboardedRaw: null,
    hasStoredFeatures: true,
    hasStoredLayout: false,
    hasConfiguredWorkspace: false,
  }),
  true
);
assert.equal(
  shouldAutoOnboard({
    onboardedRaw: null,
    hasStoredFeatures: false,
    hasStoredLayout: true,
    hasConfiguredWorkspace: false,
  }),
  true
);
assert.equal(
  shouldAutoOnboard({
    onboardedRaw: null,
    hasStoredFeatures: false,
    hasStoredLayout: false,
    hasConfiguredWorkspace: true,
  }),
  true
);
assert.equal(
  shouldAutoOnboard({
    onboardedRaw: "true",
    hasStoredFeatures: false,
    hasStoredLayout: false,
    hasConfiguredWorkspace: false,
  }),
  false
);

// Corrupt / unknown localStorage values fall back safely.
for (const bad of [null, "", "admin", "{}"]) {
  assert.equal(parseWorkspaceMode(bad), "developer");
}
assert.equal(parseWorkspaceMode("non-developer"), "non-developer");
assert.deepEqual(
  parseOverviewWidgets("{bad json", "non-developer"),
  defaultOverviewWidgets("non-developer")
);
assert.deepEqual(
  parseOverviewWidgets(JSON.stringify({ meetings: false, agents: false }), "non-developer"),
  { ...defaultOverviewWidgets("non-developer"), meetings: false, agents: false }
);

console.log("workspace_mode: ok");
