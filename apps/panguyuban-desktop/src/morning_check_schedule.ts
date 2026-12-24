export interface MorningScheduleInput {
  config: {
    enabled: boolean;
    time: string;
  };
  lastResult: {
    runDate: string;
  } | null;
  /** Local date of a failed run; suppresses auto-retry for the rest of that day. */
  lastFailedDate?: string | null;
}

/** Local calendar date formatted as "YYYY-MM-DD" (matches Rust chrono::Local). */
export function localDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function parseMinutes(hhmm: string): number {
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return 8 * 60;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (h < 0 || h > 23 || m < 0 || m > 59) return 8 * 60;
  return h * 60 + m;
}

/**
 * True when the daily check is enabled, today's scheduled local time has been
 * reached (or passed), and the check has not yet run today.
 */
export function isMorningCheckDue(state: MorningScheduleInput, now: Date): boolean {
  if (!state.config.enabled) return false;
  const today = localDateKey(now);
  if (state.lastResult?.runDate === today || state.lastFailedDate === today) return false;
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  return nowMinutes >= parseMinutes(state.config.time);
}

export function formatCheckedTime(ms: number, now: Date = new Date()): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (localDateKey(d) === localDateKey(now)) {
    return `Today, ${time}`;
  }
  const day = d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return `${day}, ${time}`;
}
