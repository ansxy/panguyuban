import assert from "node:assert/strict";
import {
  computeDropEdge,
  firstTerminalLeaf,
  maxId,
  moveLeafToEdge,
  parseSaved,
  resumeCommand,
  sessionNames,
  snapshot,
  splitLeafAtEdge,
  viewSectionsIn,
} from "./spaces_saved.ts";

const ID = "0c22040c-b395-480d-82fc-52a63414c868";
const agent = (harness, pgid, cwd = "/work/app") => ({ harness, session_id: ID, pgid, cwd });
const tab = (root) => ({ id: "t2", root, focused: "t3" });
const space = (root) => ({ id: "t1", tabs: [tab(root)], activeTab: "t2" });
const split = { dir: "row", a: { pane: "t3", cwd: "~" }, b: { pane: "t4", cwd: "~", run: "git checkout main" } };

// A pane running Claude saves its resume command and the agent's folder; others keep their folder only.
let saved = snapshot([space(split)], "t1", { cwd: { t3: "~/app", t4: "~/web" }, group: { t3: 500, t4: 600 } }, [agent("claude", 500)]);
let root = saved.spaces[0].tabs[0].root;
assert.deepEqual(root.a, { pane: "t3", cwd: "/work/app", run: `claude --resume ${ID}` });
assert.deepEqual(root.b, { pane: "t4", cwd: "~/web" }); // a one-off command is never replayed
assert.equal(saved.activeId, "t1");

// Antigravity resumes by conversation id.
assert.equal(resumeCommand(agent("antigravity", 1)), `agy --conversation ${ID}`);
// An id that is not a UUID is never typed into a shell.
assert.equal(resumeCommand({ harness: "claude", session_id: "x; rm -rf ~", pgid: 1, cwd: "/" }), null);

// A pane that has not reported yet keeps a restored resume, but not other commands.
const restored = { dir: "col", a: { pane: "t3", cwd: "/work/app", run: `claude --resume ${ID}` }, b: { pane: "t4", cwd: "~", run: "make deploy" } };
root = snapshot([space(restored)], "t1", { cwd: {}, group: {} }, []).spaces[0].tabs[0].root;
assert.equal(root.a.run, `claude --resume ${ID}`);
assert.equal(root.b.run, undefined);

// Once it reports and the agent has gone, the resume is dropped.
root = snapshot([space(restored)], "t1", { cwd: { t3: "~/app" }, group: { t3: 700 } }, []).spaces[0].tabs[0].root;
assert.deepEqual(root.a, { pane: "t3", cwd: "~/app" });

// Round trip through storage, and the next id continues past the saved ones.
const back = parseSaved(JSON.stringify(saved));
assert.deepEqual(back, saved);
assert.equal(maxId(back), 4);

// Anything unreadable or malformed starts fresh.
for (const bad of [
  null,
  "",
  "{",
  "[]",
  '{"spaces":[]}',
  '{"spaces":[{"id":"t1","tabs":[]}]}',
  '{"spaces":[{"id":"t1","tabs":[{"id":"t2","focused":"t3","root":{"dir":"row","a":{"pane":"t3","cwd":"~"}}}]}]}',
  '{"spaces":[{"id":"t1","tabs":[{"id":"t2","focused":"t3","root":{"pane":"t3","kind":"view","section":"settings"}}]}]}',
]) {
  assert.equal(parseSaved(bad), null, `should reject ${bad}`);
}

// View panes persist alongside terminals and round-trip cleanly.
const mixed = splitLeafAtEdge({ pane: "t3", cwd: "~/app" }, "t3", { pane: "t5", kind: "view", section: "requests" }, "right");
const mixedSaved = snapshot([space(mixed)], "t1", { cwd: { t3: "~/app" }, group: { t3: 700 } }, []);
assert.deepEqual(mixedSaved.spaces[0].tabs[0].root, {
  dir: "row",
  a: { pane: "t3", cwd: "~/app" },
  b: { pane: "t5", kind: "view", section: "requests" },
});
assert.deepEqual(parseSaved(JSON.stringify(mixedSaved)), mixedSaved);
assert.equal(maxId(mixedSaved), 5);
assert.deepEqual(viewSectionsIn(mixed), ["requests"]);
assert.equal(firstTerminalLeaf(mixed)?.pane, "t3");

// Moving a pane preserves its pane id (keeping live terminal shells intact) and collapses its old split.
const moved = moveLeafToEdge(mixed, "t3", "t5", "bottom");
assert.deepEqual(moved, {
  dir: "col",
  a: { pane: "t5", kind: "view", section: "requests" },
  b: { pane: "t3", cwd: "~/app" },
});
assert.deepEqual(moveLeafToEdge(mixed, "t3", "t3", "left"), mixed);

// Drop edge picks the closest normalized edge of a pane box.
const box = { left: 100, top: 50, width: 400, height: 200 };
assert.equal(computeDropEdge(box, 120, 150), "left");
assert.equal(computeDropEdge(box, 480, 150), "right");
assert.equal(computeDropEdge(box, 300, 60), "top");
assert.equal(computeDropEdge(box, 300, 240), "bottom");

console.log("spaces_saved: ok");

// A tmux session name survives snapshot in every branch, and only a safe name survives parsing.
const SN = "0c22040c-b395-480d-82fc-52a63414c868";
const withSession = { dir: "row", a: { pane: "t3", cwd: "~", session: SN }, b: { pane: "t4", cwd: "~", session: "b-1" } };
root = snapshot([space(withSession)], "t1", { cwd: {}, group: {} }, []).spaces[0].tabs[0].root;
assert.equal(root.a.session, SN);
root = snapshot([space(withSession)], "t1", { cwd: { t3: "~/x" }, group: { t3: 500, t4: 9 } }, [agent("claude", 500)]).spaces[0].tabs[0].root;
assert.equal(root.a.session, SN);
assert.equal(root.b.session, "b-1");
assert.deepEqual([...sessionNames([space(withSession)])].sort(), ["b-1", SN].sort());
const parsed = parseSaved(JSON.stringify({ spaces: [space({ dir: "row", a: { pane: "t3", cwd: "~", session: SN }, b: { pane: "t4", cwd: "~", session: "x; rm" } })], activeId: "t1" }));
assert.equal(parsed.spaces[0].tabs[0].root.a.session, SN);
assert.equal(parsed.spaces[0].tabs[0].root.b.session, undefined);
assert.equal("session" in parsed.spaces[0].tabs[0].root.b, false);

import { spaceInitials } from "./spaces_saved.ts";
assert.equal(spaceInitials("acme/backend"), "ab");
assert.equal(spaceInitials("web-dashboard"), "wd");
assert.equal(spaceInitials("backend"), "ba");
assert.equal(spaceInitials("x"), "x");
assert.equal(spaceInitials(""), "~");
