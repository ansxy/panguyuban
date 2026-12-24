import assert from "node:assert/strict";
import { minutesLabel, numberWord, todayHeadline } from "./today_logic.ts";

assert.deepEqual([1, 2, 9, 10].map(numberWord), ["One", "Two", "Nine", "10"]);
assert.equal(minutesLabel(30_000), "just now");
assert.equal(minutesLabel(6 * 60_000), "6 min");
assert.equal(minutesLabel(59 * 60_000), "59 min");
assert.equal(minutesLabel(61 * 60_000), "1 h 1 min");
assert.equal(todayHeadline(0, 0), null);
assert.deepEqual(todayHeadline(0, 3), { text: "Three agents are working.", muted: true });
assert.deepEqual(todayHeadline(2, 1), { text: "Two agents are waiting on you.", muted: false });
assert.equal(todayHeadline(1, 0).text, "One agent is waiting on you.");
console.log("today_logic ok");
