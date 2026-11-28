/** Stands in for "the base folder picked most recently", used as default for unpicked tickets. */
export const LAST_FOLDER = "";

export type TicketFolderMap = Record<string, string[]>;

function cleanList(value: unknown): string[] | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    const list = value
      .filter((v): v is string => typeof v === "string")
      .map((v) => v.trim())
      .filter(Boolean);
    return [...new Set(list)];
  }
  return null;
}

/** Reads saved ticket folders, migrating legacy single-string entries to arrays. */
export function parseTicketFolders(raw: string | null): TicketFolderMap {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: TicketFolderMap = {};
    for (const [k, v] of Object.entries(parsed)) {
      const list = cleanList(v);
      if (list !== null) out[k] = list;
    }
    return out;
  } catch {
    return {};
  }
}

/** Ordered folders assigned to `ticketKey`; falls back to the last base folder until explicitly edited. */
export function foldersForTicket(map: TicketFolderMap, ticketKey: string): string[] {
  if (Object.prototype.hasOwnProperty.call(map, ticketKey)) {
    return map[ticketKey];
  }
  return map[LAST_FOLDER] ?? [];
}

/** Appends a folder to `ticketKey` (first folder becomes Base and updates the default). */
export function addTicketFolder(map: TicketFolderMap, ticketKey: string, folder: string): TicketFolderMap {
  const f = folder.trim();
  if (!f) return map;
  const current = foldersForTicket(map, ticketKey);
  if (current.includes(f)) return { ...map, [ticketKey]: current };
  const next = [...current, f];
  return { ...map, [ticketKey]: next, [LAST_FOLDER]: [next[0]] };
}

/** Removes one folder from `ticketKey`. */
export function removeTicketFolder(map: TicketFolderMap, ticketKey: string, folder: string): TicketFolderMap {
  const next = foldersForTicket(map, ticketKey).filter((f) => f !== folder);
  return {
    ...map,
    [ticketKey]: next,
    ...(next[0] ? { [LAST_FOLDER]: [next[0]] } : {}),
  };
}

/** Moves `folder` to index 0 so it becomes the Base Space folder for `ticketKey`. */
export function promoteTicketFolder(map: TicketFolderMap, ticketKey: string, folder: string): TicketFolderMap {
  const f = folder.trim();
  if (!f) return map;
  const rest = foldersForTicket(map, ticketKey).filter((item) => item !== f);
  return { ...map, [ticketKey]: [f, ...rest], [LAST_FOLDER]: [f] };
}

/** Clipboard payload: ticket key/title + link, plus Base and Related folders when 2+ folders are selected. */
export function formatTicketContext(
  ticket: { key: string; title: string; url?: string },
  folders: string[]
): string {
  const lines = [`${ticket.key}: ${ticket.title}`];
  if (ticket.url?.trim()) lines.push(ticket.url.trim());
  if (folders.length > 1) {
    lines.push(`Base folder: ${folders[0]}`);
    lines.push(`Related folders: ${folders.slice(1).join(", ")}`);
  }
  return lines.join("\n");
}
