export type KnowledgeNoteKind = "note" | "decision" | "runbook" | "command";

export interface KnowledgeNote {
  id: string;
  projectId: string;
  title: string;
  kind: KnowledgeNoteKind;
  body: string;
  updatedAt: string; // ISO string
}

export interface KnowledgeDoc {
  rel_path: string;
  name: string;
  size: number;
  modified_ms: number;
}

export interface KnowledgePrefs {
  addedFolders: string[];
  hiddenIds: string[];
  pinnedIds: string[];
  /** Maps Plane project id -> local folder path. */
  planeLinks: Record<string, string>;
}

export interface PlaneProjectLike {
  id: string;
  identifier: string | null;
  name: string | null;
}

export interface KnowledgeProject {
  id: string;
  name: string;
  folder: string | null;
  planeId: string | null;
  planeIdentifier: string | null;
  source: "folder" | "plane" | "linked";
  pinned: boolean;
  manual: boolean;
}

export const EMPTY_PREFS: KnowledgePrefs = {
  addedFolders: [],
  hiddenIds: [],
  pinnedIds: [],
  planeLinks: {},
};

export function folderProjectId(folder: string): string {
  return `folder:${normalizeFolderPath(folder)}`;
}

export function planeProjectId(planeId: string): string {
  return `plane:${planeId}`;
}

export function normalizeFolderPath(folder: string): string {
  const trimmed = folder.trim();
  if (trimmed === "/" || trimmed === "~") return trimmed;
  return trimmed.replace(/\/+$/, "");
}

export function folderBaseName(folder: string): string {
  const norm = normalizeFolderPath(folder);
  const parts = norm.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? norm;
}

export function joinProjectPath(root: string, relPath: string): string {
  const base = normalizeFolderPath(root);
  const cleanRel = relPath.replace(/^\/+/, "");
  return base === "/" ? `/${cleanRel}` : `${base}/${cleanRel}`;
}

export function parseKnowledgePrefs(raw: string): KnowledgePrefs {
  try {
    const p = JSON.parse(raw);
    if (!p || typeof p !== "object") return EMPTY_PREFS;
    const strArr = (v: unknown): string[] =>
      Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string" && x.trim().length > 0))] : [];
    const planeLinks: Record<string, string> = {};
    if (p.planeLinks && typeof p.planeLinks === "object" && !Array.isArray(p.planeLinks)) {
      for (const [k, v] of Object.entries(p.planeLinks)) {
        if (typeof v === "string" && v.trim()) {
          planeLinks[k] = normalizeFolderPath(v);
        }
      }
    }
    return {
      addedFolders: strArr(p.addedFolders).map(normalizeFolderPath),
      hiddenIds: strArr(p.hiddenIds),
      pinnedIds: strArr(p.pinnedIds),
      planeLinks,
    };
  } catch {
    return EMPTY_PREFS;
  }
}

export function parseKnowledgeNotes(raw: string): KnowledgeNote[] {
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    const validKinds = new Set<KnowledgeNoteKind>(["note", "decision", "runbook", "command"]);
    return list.filter(
      (n): n is KnowledgeNote =>
        Boolean(
          n &&
            typeof n === "object" &&
            typeof n.id === "string" &&
            typeof n.projectId === "string" &&
            typeof n.title === "string" &&
            typeof n.body === "string" &&
            typeof n.updatedAt === "string" &&
            validKinds.has(n.kind)
        )
    );
  } catch {
    return [];
  }
}

/**
 * Merges auto-discovered folders, manually added folders, and Plane projects
 * into a single deduplicated list sorted with pinned items first.
 */
export function buildKnowledgeProjects(input: {
  discoveredFolders: string[];
  prefs: KnowledgePrefs;
  planeProjects: PlaneProjectLike[];
}): KnowledgeProject[] {
  const hidden = new Set(input.prefs.hiddenIds);
  const pinned = new Set(input.prefs.pinnedIds);
  const manualSet = new Set(input.prefs.addedFolders.map(normalizeFolderPath));
  const byFolder = new Map<string, KnowledgeProject>();
  const out: KnowledgeProject[] = [];

  const allFolders = [...new Set([...input.prefs.addedFolders, ...input.discoveredFolders])]
    .map(normalizeFolderPath)
    .filter((f) => Boolean(f) && f !== "." && f !== "/");

  for (const folder of allFolders) {
    const id = folderProjectId(folder);
    if (hidden.has(id)) continue;
    const project: KnowledgeProject = {
      id,
      name: folderBaseName(folder),
      folder,
      planeId: null,
      planeIdentifier: null,
      source: "folder",
      pinned: pinned.has(id),
      manual: manualSet.has(folder),
    };
    byFolder.set(folder, project);
    out.push(project);
  }

  for (const pp of input.planeProjects) {
    const linkedRaw = input.prefs.planeLinks[pp.id];
    const linkedFolder = linkedRaw ? normalizeFolderPath(linkedRaw) : null;
    if (linkedFolder && byFolder.has(linkedFolder)) {
      const existing = byFolder.get(linkedFolder)!;
      existing.planeId = pp.id;
      existing.planeIdentifier = pp.identifier;
      existing.source = "linked";
      if (!existing.pinned && pinned.has(planeProjectId(pp.id))) {
        existing.pinned = true;
      }
      continue;
    }
    const id = linkedFolder ? folderProjectId(linkedFolder) : planeProjectId(pp.id);
    if (hidden.has(id) || hidden.has(planeProjectId(pp.id))) continue;
    out.push({
      id,
      name: pp.name || pp.identifier || pp.id,
      folder: linkedFolder,
      planeId: pp.id,
      planeIdentifier: pp.identifier,
      source: linkedFolder ? "linked" : "plane",
      pinned: pinned.has(id) || pinned.has(planeProjectId(pp.id)),
      manual: false,
    });
  }

  out.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });
  return out;
}

/** Strictly returns only notes belonging to `projectId`, newest first. */
export function notesForProject(notes: KnowledgeNote[], projectId: string): KnowledgeNote[] {
  return notes
    .filter((n) => n.projectId === projectId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Filters a project's own docs by title/path query. */
export function filterProjectDocs(docs: KnowledgeDoc[], query: string): KnowledgeDoc[] {
  const q = query.trim().toLowerCase();
  if (!q) return docs;
  return docs.filter((d) => d.rel_path.toLowerCase().includes(q) || d.name.toLowerCase().includes(q));
}

/** Filters a project's own notes by title/kind/body query. */
export function filterProjectNotes(notes: KnowledgeNote[], query: string): KnowledgeNote[] {
  const q = query.trim().toLowerCase();
  if (!q) return notes;
  return notes.filter(
    (n) =>
      n.title.toLowerCase().includes(q) ||
      n.kind.toLowerCase().includes(q) ||
      n.body.toLowerCase().includes(q)
  );
}

export function formatDocSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return kb < 10 ? `${kb.toFixed(1)} KB` : `${Math.round(kb)} KB`;
}

export type MarkdownBlock =
  | { type: "heading"; level: number; text: string }
  | { type: "code"; lang: string; code: string }
  | { type: "quote"; lines: string[] }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "hr" }
  | { type: "table"; headers: string[]; rows: string[][] }
  | { type: "paragraph"; text: string };

function isTableSeparator(line: string): boolean {
  return /^\s*\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/.test(line);
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/** Lightweight, safe markdown block parser for Knowledge Base previews. */
export function parseMarkdownBlocks(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = line.match(/^```(\S*)/);
    if (fence) {
      const lang = fence[1] ?? "";
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: "code", lang, code: codeLines.join("\n") });
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    // Heading
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2].trim() });
      i++;
      continue;
    }

    // Table
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    // Blockquote
    if (/^\s*>/.test(line)) {
      const qLines: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push({ type: "quote", lines: qLines });
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
        i++;
      }
      blocks.push({ type: "list", ordered: false, items });
      continue;
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, ""));
        i++;
      }
      blocks.push({ type: "list", ordered: true, items });
      continue;
    }

    // Paragraph
    const pLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].startsWith("```") &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i])
    ) {
      pLines.push(lines[i].trim());
      i++;
    }
    blocks.push({ type: "paragraph", text: pLines.join(" ") });
  }

  return blocks;
}

export function isSafeLinkUrl(url: string): boolean {
  const trimmed = url.trim().toLowerCase();
  return trimmed.startsWith("https://") || trimmed.startsWith("http://") || trimmed.startsWith("mailto:");
}
