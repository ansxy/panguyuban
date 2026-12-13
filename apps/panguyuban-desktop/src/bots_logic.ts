export interface BotScheduleDraft {
  enabled: boolean;
  cron: string;
}

export interface BotDraft {
  id: string;
  name: string;
  description: string;
  specialtyPrompt: string;
  taskPrompt: string;
  harness: "claude" | "antigravity";
  model: string | null;
  permissionMode: "read_only" | "auto" | "bypass";
  cwd: string;
  skills: string[];
  plugins: string[];
  mcps: string[];
  assignedAgent: { kind: "roster" | "bot"; id: string; mode: "handoff" | "delegate" } | null;
  schedule: BotScheduleDraft;
  timeoutSecs: number;
}

export const CRON_PRESETS: { label: string; cron: string }[] = [
  { label: "Every 30m", cron: "*/30 * * * *" },
  { label: "Every hour", cron: "0 * * * *" },
  { label: "Daily at 09:00", cron: "0 9 * * *" },
  { label: "Weekdays at 09:00", cron: "0 9 * * 1-5" },
];

export function blankBot(): BotDraft {
  return {
    id: `bot-${Date.now()}`,
    name: "",
    description: "",
    specialtyPrompt: "",
    taskPrompt: "",
    harness: "claude",
    model: null,
    permissionMode: "auto",
    cwd: "~",
    skills: [],
    plugins: [],
    mcps: [],
    assignedAgent: null,
    schedule: { enabled: false, cron: "0 9 * * 1-5" },
    timeoutSecs: 300,
  };
}

function validCronPart(part: string, min: number, max: number, isDow: boolean): boolean {
  if (!part) return false;
  const upper = isDow ? 7 : max;
  const parseNum = (s: string): number | null => {
    if (!/^\d+$/.test(s)) return null;
    const n = Number(s);
    return n >= min && n <= upper ? n : null;
  };
  const slash = part.split("/");
  if (slash.length > 2) return false;
  const base = slash[0];
  if (slash.length === 2) {
    if (!/^\d+$/.test(slash[1])) return false;
    const step = Number(slash[1]);
    if (step <= 0 || step > max) return false;
  }
  if (base === "*") return true;
  if (base.includes("-")) {
    const range = base.split("-");
    if (range.length !== 2) return false;
    const a = parseNum(range[0]);
    const b = parseNum(range[1]);
    return a !== null && b !== null && a <= b;
  }
  return parseNum(base) !== null;
}

function validCronField(field: string, min: number, max: number, isDow: boolean): boolean {
  if (!field) return false;
  return field.split(",").every((p) => validCronPart(p, min, max, isDow));
}

export function isValidCron(expr: string): boolean {
  const fields = expr.trim().split(/\s+/).filter(Boolean);
  if (fields.length !== 5) return false;
  return (
    validCronField(fields[0], 0, 59, false) &&
    validCronField(fields[1], 0, 23, false) &&
    validCronField(fields[2], 1, 31, false) &&
    validCronField(fields[3], 1, 12, false) &&
    validCronField(fields[4], 0, 6, true)
  );
}

export function describeCron(expr: string): string {
  const trimmed = expr.trim();
  const preset = CRON_PRESETS.find((p) => p.cron === trimmed);
  return preset ? preset.label : trimmed;
}
