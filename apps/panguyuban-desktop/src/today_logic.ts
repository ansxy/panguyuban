// Pure helpers for the Today hero and agent cards (no React, so a .check.mjs can import it).
const WORDS = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];

export function numberWord(n: number): string {
  return n >= 1 && n <= 9 ? WORDS[n] : String(n);
}

/** "just now" under a minute, "6 min", "1 h 1 min" past an hour. */
export function minutesLabel(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min`;
  return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m / 60} h`;
}

/** Hero headline; null means keep the greeting. */
export function todayHeadline(waiting: number, busy: number): { text: string; muted: boolean } | null {
  if (waiting > 0) {
    return { text: `${numberWord(waiting)} agent${waiting === 1 ? " is" : "s are"} waiting on you.`, muted: false };
  }
  if (busy > 0) {
    return { text: `${numberWord(busy)} agent${busy === 1 ? " is" : "s are"} working.`, muted: true };
  }
  return null;
}

export function projectName(cwd: string): string {
  return cwd.replace(/\/+$/, "").split("/").pop() || cwd;
}
