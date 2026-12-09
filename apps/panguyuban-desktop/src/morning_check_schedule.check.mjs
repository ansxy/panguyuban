import assert from "node:assert/strict";
import { isMorningCheckDue, localDateKey } from "./morning_check_schedule.ts";

const morningBefore = new Date(2026, 4, 10, 7, 59);
const morningExact = new Date(2026, 4, 10, 8, 0);
const morningLate = new Date(2026, 4, 10, 10, 15);
const todayKey = localDateKey(morningExact);

// Disabled never runs.
assert.equal(
  isMorningCheckDue({ config: { enabled: false, time: "08:00" }, lastResult: null }, morningLate),
  false
);

// Before scheduled time does not run.
assert.equal(
  isMorningCheckDue({ config: { enabled: true, time: "08:00" }, lastResult: null }, morningBefore),
  false
);

// At exact scheduled time runs when no result yet.
assert.equal(
  isMorningCheckDue({ config: { enabled: true, time: "08:00" }, lastResult: null }, morningExact),
  true
);

// Catch-up: opened later in the morning and last run was yesterday.
assert.equal(
  isMorningCheckDue(
    { config: { enabled: true, time: "08:00" }, lastResult: { runDate: "2026-05-09" } },
    morningLate
  ),
  true
);

// Already ran today does not re-run.
assert.equal(
  isMorningCheckDue(
    { config: { enabled: true, time: "08:00" }, lastResult: { runDate: todayKey } },
    morningLate
  ),
  false
);

console.log("morning_check_schedule: ok");
