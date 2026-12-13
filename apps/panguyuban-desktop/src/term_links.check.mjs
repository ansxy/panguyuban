import assert from "node:assert/strict";
import { findPathLinks } from "./term_links.ts";

const texts = (line) => findPathLinks(line).map((m) => m.text);

assert.deepEqual(
  texts("Edited /Users/ansar/project/panguyuban/src/App.tsx:42:10."),
  ["/Users/ansar/project/panguyuban/src/App.tsx:42:10"]
);
assert.deepEqual(
  texts("Folder: ~/project/panguyuban and ./README.md"),
  ["~/project/panguyuban", "./README.md"]
);
assert.deepEqual(
  texts("See `apps/panguyuban-desktop/src/Terminal.tsx:52` (file:///tmp/out.log#L5)"),
  ["apps/panguyuban-desktop/src/Terminal.tsx:52", "file:///tmp/out.log#L5"]
);
assert.deepEqual(
  texts("Open https://github.com/ansxy/panguyuban/blob/main/README.md now"),
  []
);
assert.deepEqual(
  texts("Progress 3/4 and read/write done"),
  []
);

const line = "at src/App.tsx:12";
const [match] = findPathLinks(line);
assert.equal(line.slice(match.start, match.end), "src/App.tsx:12");

console.log("term_links: ok");
