import assert from "node:assert/strict";
import {
  buildKnowledgeProjects,
  EMPTY_PREFS,
  filterProjectDocs,
  filterProjectNotes,
  folderProjectId,
  isSafeLinkUrl,
  joinProjectPath,
  notesForProject,
  parseKnowledgeNotes,
  parseKnowledgePrefs,
  parseMarkdownBlocks,
  planeProjectId,
} from "./knowledge_logic.ts";

// Project discovery, deduplication, Plane linking, pinning, and hiding.
const projects = buildKnowledgeProjects({
  discoveredFolders: ["~/project/alpha/", "~/project/beta", ".", "/"],
  prefs: {
    addedFolders: ["~/project/gamma"],
    hiddenIds: [folderProjectId("~/project/beta")],
    pinnedIds: [folderProjectId("~/project/gamma")],
    planeLinks: { "p-1": "~/project/alpha" },
  },
  planeProjects: [
    { id: "p-1", identifier: "ALP", name: "Alpha Work" },
    { id: "p-2", identifier: "OPS", name: "Operations" },
  ],
});

assert.deepEqual(
  projects.map((p) => ({ id: p.id, name: p.name, source: p.source, pinned: p.pinned, planeIdentifier: p.planeIdentifier })),
  [
    { id: "folder:~/project/gamma", name: "gamma", source: "folder", pinned: true, planeIdentifier: null },
    { id: "folder:~/project/alpha", name: "alpha", source: "linked", pinned: false, planeIdentifier: "ALP" },
    { id: "plane:p-2", name: "Operations", source: "plane", pinned: false, planeIdentifier: "OPS" },
  ]
);

// Strict per-project note scoping (no cross-project bleed).
const notes = parseKnowledgeNotes(
  JSON.stringify([
    {
      id: "n1",
      projectId: folderProjectId("~/project/alpha"),
      title: "Deploy runbook",
      kind: "runbook",
      body: "Run make deploy",
      updatedAt: "2026-12-20T10:00:00Z",
    },
    {
      id: "n2",
      projectId: folderProjectId("~/project/alpha"),
      title: "Auth decision",
      kind: "decision",
      body: "Use JWT",
      updatedAt: "2026-12-21T10:00:00Z",
    },
    {
      id: "n3",
      projectId: planeProjectId("p-2"),
      title: "Deploy checklist",
      kind: "runbook",
      body: "Secret ops only",
      updatedAt: "2026-12-22T10:00:00Z",
    },
  ])
);

const alphaNotes = notesForProject(notes, folderProjectId("~/project/alpha"));
assert.deepEqual(alphaNotes.map((n) => n.id), ["n2", "n1"]);
assert.deepEqual(filterProjectNotes(alphaNotes, "deploy").map((n) => n.id), ["n1"]);
assert.equal(filterProjectNotes(alphaNotes, "secret ops").length, 0);

// Doc filtering and path joining.
const docs = [
  { rel_path: "README.md", name: "README.md", size: 100, modified_ms: 1 },
  { rel_path: "docs/api.md", name: "api.md", size: 200, modified_ms: 2 },
];
assert.deepEqual(filterProjectDocs(docs, "api").map((d) => d.rel_path), ["docs/api.md"]);
assert.equal(joinProjectPath("~/project/alpha/", "/docs/api.md"), "~/project/alpha/docs/api.md");

// Prefs parser falls back safely on bad JSON.
assert.deepEqual(parseKnowledgePrefs("{broken"), EMPTY_PREFS);

// Markdown block parser covers core elements.
const blocks = parseMarkdownBlocks(
  "# Title\n\nParagraph text.\n\n```ts\nconst x = 1;\n```\n\n- one\n- two\n\n> quoted\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n"
);
assert.deepEqual(blocks.map((b) => b.type), ["heading", "paragraph", "code", "list", "quote", "table"]);
assert.equal(isSafeLinkUrl("https://example.com"), true);
assert.equal(isSafeLinkUrl("javascript:alert(1)"), false);

console.log("knowledge_logic.check.mjs passed");
