export type ModelTier = "inherit" | "fast" | "standard" | "pro";
export type ToolAccess = "read_write" | "read_only";

export interface RosterAgent {
  id: string;
  slug: string;
  /** 1-line trigger description — the only part idle leaders see. */
  trigger: string;
  model: ModelTier;
  tools: ToolAccess;
  /** Full personality & rules loaded only inside the fresh subagent. */
  prompt: string;
  targets: Record<string, boolean>;
  updatedAt: number;
}

export const MODEL_TIERS: { value: ModelTier; label: string }[] = [
  { value: "inherit", label: "Inherit" },
  { value: "fast", label: "Fast" },
  { value: "standard", label: "Standard" },
  { value: "pro", label: "Pro" },
];

export const TOOL_ACCESS: { value: ToolAccess; label: string }[] = [
  { value: "read_write", label: "Read + Write" },
  { value: "read_only", label: "Read-only" },
];

export const DEFAULT_TARGETS: Record<string, boolean> = {
  claude: true,
  antigravity: true,
  codex: false,
};

/** Converts arbitrary input into a valid lowercase agent slug (max 48 chars). */
export function slugifyAgent(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

/** Rough token estimate (~4 chars/token) so the user can see leader vs subagent footprint. */
export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  return trimmed ? Math.ceil(trimmed.length / 4) : 0;
}

/** One-line call snippet to paste into a leader agent instead of rewriting a persona prompt. */
export function formatDispatchSnippet(agent: Pick<RosterAgent, "slug">): string {
  const slug = slugifyAgent(agent.slug) || "specialist";
  return `Delegate this task to the ${slug} specialist subagent.`;
}

function asModelTier(v: unknown): ModelTier {
  return v === "fast" || v === "standard" || v === "pro" || v === "inherit" ? v : "standard";
}

function asToolAccess(v: unknown): ToolAccess {
  return v === "read_only" || v === "read_write" ? v : "read_write";
}

export function parseRoster(raw: string): RosterAgent[] {
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list
      .filter((item): item is Record<string, unknown> => !!item && typeof item === "object")
      .map((item, idx) => ({
        id: typeof item.id === "string" && item.id ? item.id : `r-${idx}`,
        slug: typeof item.slug === "string" ? item.slug : "",
        trigger: typeof item.trigger === "string" ? item.trigger : "",
        model: asModelTier(item.model),
        tools: asToolAccess(item.tools),
        prompt: typeof item.prompt === "string" ? item.prompt : "",
        targets:
          item.targets && typeof item.targets === "object"
            ? (item.targets as Record<string, boolean>)
            : { ...DEFAULT_TARGETS },
        updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : Date.now(),
      }));
  } catch {
    return [];
  }
}

export function newBlankAgent(existing: RosterAgent[]): RosterAgent {
  const used = new Set(existing.map((a) => a.slug));
  let n = existing.length + 1;
  let slug = `specialist-${n}`;
  while (used.has(slug)) {
    n += 1;
    slug = `specialist-${n}`;
  }
  return {
    id: crypto.randomUUID?.() ?? `r-${Date.now()}-${n}`,
    slug,
    trigger: "",
    model: "standard",
    tools: "read_write",
    prompt: "",
    targets: { ...DEFAULT_TARGETS },
    updatedAt: Date.now(),
  };
}
