import assert from "node:assert/strict";
import { blankBot, CRON_PRESETS, describeCron, isValidCron } from "./bots_logic.ts";

// Valid 5-field cron expressions
assert.equal(isValidCron("0 9 * * 1-5"), true);
assert.equal(isValidCron("*/15 * * * *"), true);
assert.equal(isValidCron("30 8,18 * * 0,7"), true);

// Invalid cron expressions
assert.equal(isValidCron(""), false);
assert.equal(isValidCron("* * *"), false);
assert.equal(isValidCron("*/0 * * * *"), false);
assert.equal(isValidCron("60 * * * *"), false);
assert.equal(isValidCron("0 24 * * *"), false);
assert.equal(isValidCron("0 9 * * 8"), false);
assert.equal(isValidCron("*/4294967295 * * * *"), false);
assert.equal(isValidCron("0 0 */40 * *"), false);

// Preset descriptions
assert.ok(CRON_PRESETS.length >= 4);
assert.equal(describeCron("0 9 * * 1-5"), "Weekdays at 09:00");
assert.equal(describeCron("0 * * * *"), "Every hour");
assert.equal(describeCron("15 14 * * *"), "15 14 * * *");

// Blank bot defaults
const b = blankBot();
assert.equal(b.harness, "claude");
assert.equal(b.permissionMode, "auto");
assert.equal(b.schedule.enabled, false);
assert.equal(b.timeoutSecs, 300);
assert.equal(b.cwd, "~");
assert.deepEqual(b.skills, []);
assert.deepEqual(b.plugins, []);
assert.deepEqual(b.mcps, []);
assert.equal(b.assignedAgent, null);

console.log("bots_logic: ok");
