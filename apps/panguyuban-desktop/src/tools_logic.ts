export type JsonIndent = 2 | 4 | "tab";

export type JsonResult =
  | {
      ok: true;
      output: string;
      stats: { bytes: number; lines: number; keys: number };
    }
  | {
      ok: false;
      error: string;
      line?: number;
      column?: number;
    };

function countKeys(value: unknown): number {
  if (Array.isArray(value)) {
    return value.reduce((sum, item) => sum + countKeys(item), 0);
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    return entries.reduce((sum, [, v]) => sum + 1 + countKeys(v), 0);
  }
  return 0;
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortKeysDeep((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

function lineColFromPosition(text: string, pos: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(pos, text.length));
  const before = text.slice(0, clamped);
  const lines = before.split("\n");
  return { line: lines.length, column: lines[lines.length - 1].length + 1 };
}

function parseJsonError(raw: string, err: unknown): { error: string; line?: number; column?: number } {
  const msg = err instanceof Error ? err.message : String(err);
  const lineColMatch = msg.match(/line\s+(\d+)\s+column\s+(\d+)/i);
  if (lineColMatch) {
    return {
      error: msg,
      line: Number(lineColMatch[1]),
      column: Number(lineColMatch[2]),
    };
  }
  const posMatch = msg.match(/position\s+(\d+)/i);
  if (posMatch) {
    const { line, column } = lineColFromPosition(raw, Number(posMatch[1]));
    return { error: msg, line, column };
  }
  return { error: msg };
}

export function formatJson(raw: string, indent: JsonIndent = 2, sortKeys = false): JsonResult {
  if (!raw.trim()) {
    return { ok: false, error: "Input is empty." };
  }
  try {
    const parsed = JSON.parse(raw);
    const value = sortKeys ? sortKeysDeep(parsed) : parsed;
    const space = indent === "tab" ? "\t" : indent;
    const output = JSON.stringify(value, null, space);
    return {
      ok: true,
      output,
      stats: {
        bytes: new TextEncoder().encode(output).length,
        lines: output.split("\n").length,
        keys: countKeys(value),
      },
    };
  } catch (err) {
    return { ok: false, ...parseJsonError(raw, err) };
  }
}

export function minifyJson(raw: string, sortKeys = false): JsonResult {
  if (!raw.trim()) {
    return { ok: false, error: "Input is empty." };
  }
  try {
    const parsed = JSON.parse(raw);
    const value = sortKeys ? sortKeysDeep(parsed) : parsed;
    const output = JSON.stringify(value);
    return {
      ok: true,
      output,
      stats: {
        bytes: new TextEncoder().encode(output).length,
        lines: 1,
        keys: countKeys(value),
      },
    };
  } catch (err) {
    return { ok: false, ...parseJsonError(raw, err) };
  }
}

export type PageRangeResult =
  | { ok: true; groups: number[][]; uniquePages: number[] }
  | { ok: false; error: string };

/** Parses 1-based page ranges like "1-3, 5, 7-8" against a PDF with `totalPages` pages. */
export function parsePageRanges(input: string, totalPages: number): PageRangeResult {
  if (totalPages < 1) {
    return { ok: false, error: "PDF has no pages." };
  }
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: false, error: "Enter at least one page or range (for example: 1-3, 5)." };
  }

  const parts = trimmed.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) {
    return { ok: false, error: "Enter at least one page or range." };
  }

  const groups: number[][] = [];
  const seen = new Set<number>();
  const uniquePages: number[] = [];

  for (const part of parts) {
    const rangeMatch = part.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      if (start < 1 || end < 1 || start > totalPages || end > totalPages) {
        return { ok: false, error: `Range "${part}" is outside 1–${totalPages}.` };
      }
      if (start > end) {
        return { ok: false, error: `Range "${part}" is reversed (start must be ≤ end).` };
      }
      const group: number[] = [];
      for (let p = start; p <= end; p++) {
        group.push(p);
        if (!seen.has(p)) {
          seen.add(p);
          uniquePages.push(p);
        }
      }
      groups.push(group);
      continue;
    }

    if (/^\d+$/.test(part)) {
      const page = Number(part);
      if (page < 1 || page > totalPages) {
        return { ok: false, error: `Page ${page} is outside 1–${totalPages}.` };
      }
      groups.push([page]);
      if (!seen.has(page)) {
        seen.add(page);
        uniquePages.push(page);
      }
      continue;
    }

    return { ok: false, error: `Invalid page range "${part}". Use numbers or ranges like 1-3, 5.` };
  }

  return { ok: true, groups, uniquePages };
}

/** Formats a set of 1-based page numbers into compact ranges like "1-3, 5, 7-8". */
export function formatPagesAsRanges(pages: number[]): string {
  const sorted = [...new Set(pages.filter((p) => Number.isInteger(p) && p >= 1))].sort((a, b) => a - b);
  if (sorted.length === 0) return "";
  const ranges: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    if (cur === prev + 1) {
      prev = cur;
    } else {
      ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
      start = cur;
      prev = cur;
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}-${prev}`);
  return ranges.join(", ");
}

export type PdfPageSize = "a4" | "letter" | "fit";
export type PdfOrientation = "auto" | "portrait" | "landscape";

const PAGE_DIMENSIONS: Record<"a4" | "letter", [number, number]> = {
  a4: [595.28, 841.89],
  letter: [612, 792],
};

/** Computes PDF page dimensions and centered image rectangle in points (72 pt = 1 in). */
export function computeImagePlacement(
  imgW: number,
  imgH: number,
  pageSize: PdfPageSize,
  orientation: PdfOrientation,
  marginPt: number
): { pageWidth: number; pageHeight: number; x: number; y: number; width: number; height: number } {
  const safeW = Math.max(1, imgW);
  const safeH = Math.max(1, imgH);
  const margin = Math.max(0, marginPt);

  if (pageSize === "fit") {
    return {
      pageWidth: safeW + margin * 2,
      pageHeight: safeH + margin * 2,
      x: margin,
      y: margin,
      width: safeW,
      height: safeH,
    };
  }

  const [shortSide, longSide] = PAGE_DIMENSIONS[pageSize];
  const isLandscape =
    orientation === "landscape" || (orientation === "auto" && safeW > safeH);
  const pageWidth = isLandscape ? longSide : shortSide;
  const pageHeight = isLandscape ? shortSide : longSide;

  const availW = Math.max(1, pageWidth - margin * 2);
  const availH = Math.max(1, pageHeight - margin * 2);
  const scale = Math.min(availW / safeW, availH / safeH);
  const width = safeW * scale;
  const height = safeH * scale;
  const x = (pageWidth - width) / 2;
  const y = (pageHeight - height) / 2;

  return { pageWidth, pageHeight, x, y, width, height };
}
