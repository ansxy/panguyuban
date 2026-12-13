export interface TermLinkMatch {
  text: string;
  /** 0-based inclusive start index in the line. */
  start: number;
  /** 0-based exclusive end index in the line. */
  end: number;
}

const URL_RE = /\bhttps?:\/\/[^\s'"<>()[\]`]+/g;
// Matches file:// URLs, absolute paths, ~/ paths, ./ or ../ paths, and relative file paths (with extension or :line).
const PATH_RE =
  /(?:file:\/\/[^\s'"<>()[\]`]+|(?:~\/|\.\.?\/|\/)[A-Za-z0-9._@%+\-/]+(?::\d+(?::\d+)?)?|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._@%+\-]+)+(?:(?:\.[A-Za-z0-9_-]+)?(?::\d+(?::\d+)?)))/g;
const TRAILING_PUNCT_RE = /[.,;:!?)'"\]}>]+$/;
const HAS_EXT_OR_LINE_RE = /(?:\.[A-Za-z][A-Za-z0-9_-]{0,9}|:\d+(?::\d+)?)$/;

/** Finds clickable file:// URLs and local file/folder paths in a single terminal line. */
export function findPathLinks(line: string): TermLinkMatch[] {
  const urlSpans: [number, number][] = [];
  for (const m of line.matchAll(URL_RE)) {
    if (m.index !== undefined) urlSpans.push([m.index, m.index + m[0].length]);
  }

  const results: TermLinkMatch[] = [];
  for (const m of line.matchAll(PATH_RE)) {
    if (m.index === undefined) continue;
    const start = m.index;
    let text = m[0];
    // Strip trailing prose punctuation without stripping :line or :line:col.
    while (TRAILING_PUNCT_RE.test(text) && !/:\d+$/.test(text)) {
      text = text.replace(TRAILING_PUNCT_RE, "");
    }
    if (!text) continue;
    const end = start + text.length;

    // Skip anything overlapping an http(s) URL (WebLinksAddon handles those).
    if (urlSpans.some(([uStart, uEnd]) => start < uEnd && end > uStart)) continue;

    // Must sit on a clean left boundary (start of line, whitespace, quote, bracket, backtick, or =).
    if (start > 0 && !/[\s'"`([<{=,]/.test(line[start - 1])) continue;

    // Bare relative paths (no leading /, ~/, ./, ../, or file://) need a file extension or :line
    // so ratios like 12/34 or prose like read/write don't turn into false links.
    const hasRootPrefix = /^(?:file:\/\/|\/|~\/|\.\.?\/)/.test(text);
    if (!hasRootPrefix && !HAS_EXT_OR_LINE_RE.test(text)) continue;

    // Single-slash root paths like "/" or "/a" are usually flags or prose; require at least 2 chars after /.
    if (text.startsWith("/") && text.length < 3) continue;

    results.push({ text, start, end });
  }
  return results;
}
