import assert from "node:assert/strict";
import {
  computeImagePlacement,
  formatJson,
  formatPagesAsRanges,
  minifyJson,
  parsePageRanges,
} from "./tools_logic.ts";

// JSON Prettier: formatting, indent options, key sorting, minify, errors.
const pretty2 = formatJson('{"b":1,"a":[2,3]}', 2, false);
assert.equal(pretty2.ok, true);
if (pretty2.ok) {
  assert.equal(pretty2.output, '{\n  "b": 1,\n  "a": [\n    2,\n    3\n  ]\n}');
  assert.equal(pretty2.stats.keys, 2);
  assert.equal(pretty2.stats.lines, 7);
}

const prettySorted = formatJson('{"b":1,"a":{"d":4,"c":3}}', "tab", true);
assert.equal(prettySorted.ok, true);
if (prettySorted.ok) {
  assert.equal(prettySorted.output, '{\n\t"a": {\n\t\t"c": 3,\n\t\t"d": 4\n\t},\n\t"b": 1\n}');
  assert.equal(prettySorted.stats.keys, 4);
}

const minified = minifyJson('{\n  "b": 1,\n  "a": 2\n}', true);
assert.equal(minified.ok, true);
if (minified.ok) {
  assert.equal(minified.output, '{"a":2,"b":1}');
  assert.equal(minified.stats.lines, 1);
}

const emptyRes = formatJson("   ");
assert.equal(emptyRes.ok, false);

const badRes = formatJson('{"a": 1,\n"b": }');
assert.equal(badRes.ok, false);
if (!badRes.ok) {
  assert.ok(badRes.error.length > 0);
}

// Split PDF: page range parsing & formatting.
const parsed = parsePageRanges("1-3, 5, 7-8", 10);
assert.equal(parsed.ok, true);
if (parsed.ok) {
  assert.deepEqual(parsed.groups, [[1, 2, 3], [5], [7, 8]]);
  assert.deepEqual(parsed.uniquePages, [1, 2, 3, 5, 7, 8]);
}

assert.equal(parsePageRanges("1-12", 10).ok, false);
assert.equal(parsePageRanges("5-2", 10).ok, false);
assert.equal(parsePageRanges("abc", 10).ok, false);
assert.equal(parsePageRanges("", 10).ok, false);
assert.equal(parsePageRanges("0", 10).ok, false);

assert.equal(formatPagesAsRanges([3, 1, 2, 5, 8, 7, 2]), "1-3, 5, 7-8");
assert.equal(formatPagesAsRanges([]), "");

// Image to PDF: placement geometry.
const landscapeAuto = computeImagePlacement(1600, 900, "a4", "auto", 24);
assert.ok(landscapeAuto.pageWidth > landscapeAuto.pageHeight);
assert.ok(landscapeAuto.width <= landscapeAuto.pageWidth - 48 + 0.01);
assert.ok(landscapeAuto.height <= landscapeAuto.pageHeight - 48 + 0.01);

const fit = computeImagePlacement(800, 600, "fit", "auto", 10);
assert.equal(fit.pageWidth, 820);
assert.equal(fit.pageHeight, 620);
assert.equal(fit.x, 10);
assert.equal(fit.y, 10);

console.log("tools_logic: ok");
