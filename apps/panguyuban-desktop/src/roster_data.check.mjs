import assert from "node:assert/strict";
import {
  estimateTokens,
  formatDispatchSnippet,
  newBlankAgent,
  parseRoster,
  slugifyAgent,
} from "./roster_data.ts";

assert.equal(slugifyAgent("  TypeScript Craftsman!  "), "typescript-craftsman");
assert.equal(slugifyAgent("Rust / Tauri_Backend"), "rust-tauri-backend");
assert.equal(slugifyAgent("a".repeat(80)).length, 48);

assert.equal(estimateTokens(""), 0);
assert.equal(estimateTokens("Strict TypeScript & React implementer"), 10);

assert.equal(
  formatDispatchSnippet({ slug: "ts-craftsman" }),
  "Delegate this task to the ts-craftsman specialist subagent."
);

const parsed = parseRoster(
  JSON.stringify([
    {
      id: "1",
      slug: "strict-reviewer",
      trigger: "Bugs and edge cases",
      model: "pro",
      tools: "read_only",
      prompt: "Check diffs carefully.",
      targets: { claude: true, antigravity: true, codex: false },
      updatedAt: 100,
    },
  ])
);
assert.equal(parsed.length, 1);
assert.equal(parsed[0].model, "pro");
assert.equal(parsed[0].tools, "read_only");
assert.deepEqual(parseRoster("not-json"), []);

const blank = newBlankAgent(parsed);
assert.equal(blank.slug, "specialist-2");

console.log("roster_data: ok");
