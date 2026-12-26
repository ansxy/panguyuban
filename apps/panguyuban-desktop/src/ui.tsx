import React, { useEffect, useRef, useState } from "react";

const ICONS = {
  home: "M2.5 7.5 8 3l5.5 4.5V13a.5.5 0 0 1-.5.5H3a.5.5 0 0 1-.5-.5z M6.5 13.5v-4h3v4",
  ticket: "M4 3.5h8A1.5 1.5 0 0 1 13.5 5v6a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 11V5A1.5 1.5 0 0 1 4 3.5z M5.5 6.5h5 M5.5 9.5h3",
  pr: "M4.5 5.5v5 M6 4a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z M6 12a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z M13 12a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0z M11.5 10.5V7a2 2 0 0 0-2-2H8",
  agents: "M8 2.5l1.4 4.1 4.1 1.4-4.1 1.4L8 13.5l-1.4-4.1L2.5 8l4.1-1.4z",
  bots: "M4 5.5h8a1.5 1.5 0 0 1 1.5 1.5v4.5A1.5 1.5 0 0 1 12 13H4a1.5 1.5 0 0 1-1.5-1.5V7A1.5 1.5 0 0 1 4 5.5z M8 2.5v3 M6 9h.01 M10 9h.01",
  runtime: "M8 2.5 13 5.25v5.5L8 13.5 3 10.75v-5.5z M3 5.25 8 8l5-2.75 M8 8v5.5",
  prototypes: "M4 2.5h8A1.5 1.5 0 0 1 13.5 4v8a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 12V4A1.5 1.5 0 0 1 4 2.5z M2.5 6h11 M6.5 6v7.5",
  design: "M3 13l.5-2.5 7-7 2 2-7 7z M9 5l2 2",
  requests: "M3 5.5h9.5 M10 3l2.5 2.5L10 8 M13 10.5H3.5 M6 8l-2.5 2.5L6 13",
  map: "M3 4.5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 0 0-3 0z M10 11.5a1.5 1.5 0 1 0 3 0 1.5 1.5 0 0 0-3 0z M10.5 4.5h2.5 M6 5.5l4.5 5 M3.5 11.5h3",
  memory: "M3.5 2.5h9v11l-4.5-2.5-4.5 2.5z",
  knowledge: "M2.5 3.5h4a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 0-1.5-1.5h-4z M13.5 3.5h-4A1.5 1.5 0 0 0 8 5v8a1.5 1.5 0 0 1 1.5-1.5h4z",
  tools: "M10.8 2.8a3.2 3.2 0 0 0-3.6 4.6L3 11.6 4.4 13l4.2-4.2a3.2 3.2 0 0 0 4.6-3.6l-1.9 1.9-1.8-.6-.6-1.8z",
  settings: "M10 8a2 2 0 1 1-4 0 2 2 0 0 1 4 0z M6.6 2.5h2.8l.4 1.5a4.3 4.3 0 0 1 1.1.6l1.5-.4 1.4 2.4-1.1 1.1a4.5 4.5 0 0 1 0 1.2l1.1 1.1-1.4 2.4-1.5-.4a4.3 4.3 0 0 1-1.1.6l-.4 1.5H6.6l-.4-1.5a4.3 4.3 0 0 1-1.1-.6l-1.5.4-1.4-2.4 1.1-1.1a4.5 4.5 0 0 1 0-1.2L2.2 6.6l1.4-2.4 1.5.4a4.3 4.3 0 0 1 1.1-.6z",
  collapse: "M7.5 4l-4 4 4 4 M12.5 4l-4 4 4 4",
  expand: "M8.5 4l4 4-4 4 M3.5 4l4 4-4 4",
  refresh: "M13 8a5 5 0 1 1-1.5-3.5 M13.5 2.5V5H11",
  files: "M2.5 4h4L8 5.5h5.5V13h-11z",
  changes: "M8 3v5 M5.5 5.5h5 M5.5 11.5h5",
  chevronDown: "M4.5 6.25 8 9.75l3.5-3.5",
  chevronRight: "M6.25 4.5 9.75 8l-3.5 3.5",
  prev: "M9.75 4.5 6.25 8l3.5 3.5",
  next: "M6.25 4.5 9.75 8l-3.5 3.5",
  plus: "M8 3.5v9 M3.5 8h9",
  close: "M4.5 4.5l7 7 M11.5 4.5l-7 7",
  terminal: "M3 5l3 3-3 3 M8.5 11H13",
} as const;

export type IconName = keyof typeof ICONS;

/** The Bale mark (app-icon.svg) in the theme's accent colour. Decorative: the wordmark beside it names the app. */
export function Logo({ size = 18 }: { size?: number }) {
  return (
    <svg className="logo" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5 31 Q12 31 16 26.5 L32 11 L48 26.5 Q52 31 59 31" />
        <path d="M18 33 V53 M46 33 V53 M11 54 H53" />
      </g>
      <circle cx="32" cy="43" r="4.5" fill="currentColor" />
    </svg>
  );
}

/** 16px line icon in the current text colour. Decorative: label the button, not the icon. */
export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}

/** Segmented filter above a list (replaces the old per-filter sidebar menu). */
export function FilterTabs<T extends string>(props: {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: { value: T; label: string; count: number }[];
}) {
  return (
    <div className="filter-tabs" role="group" aria-label={props.label}>
      {props.options.map((o) => (
        <button
          key={o.value}
          type="button"
          className="filter-tab"
          aria-pressed={props.value === o.value}
          onClick={() => props.onChange(o.value)}
        >
          {o.label}
          <span className="measured">{o.count}</span>
        </button>
      ))}
    </div>
  );
}

type DiffFile = { path: string; lines: string[]; adds: number; dels: number };

/**
 * Splits a unified diff into one entry per file (at each `diff --git` header),
 * dropping the index/---/+++ header lines. A headerless diff is one "changes" file.
 */
function splitDiffByFile(lines: string[]): DiffFile[] {
  const files: DiffFile[] = [];
  let current: DiffFile | null = null;
  let inHeader = false;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      const path = line.split(" b/").pop() ?? line;
      current = { path, lines: [], adds: 0, dels: 0 };
      files.push(current);
      inHeader = true;
      continue;
    }
    if (!current) {
      current = { path: "changes", lines: [], adds: 0, dels: 0 };
      files.push(current);
    }
    if (inHeader && !line.startsWith("@@")) {
      // rename/binary/mode notes are worth keeping; index and ---/+++ are not
      if (/^(rename|Binary|new file|deleted file|similarity)/.test(line)) current.lines.push(line);
      continue;
    }
    inHeader = false;
    current.lines.push(line);
    if (line.startsWith("+")) current.adds++;
    else if (line.startsWith("-")) current.dels++;
  }
  return files;
}

/** A unified diff as one collapsible block per file, with +/− counts. */
export function DiffFiles({ lines }: { lines: string[] }) {
  return (
    <div className="diff-files">
      {splitDiffByFile(lines).map((file) => (
        <details key={file.path} className="diff-file" open>
          <summary className="diff-file-head">
            <span className="diff-file-path">{file.path}</span>
            <span className="diff-file-stat">
              <span className="diff-stat-plus">+{file.adds}</span>{" "}
              <span className="diff-stat-minus">−{file.dels}</span>
            </span>
          </summary>
          <div className="diff-panel" aria-label={`Diff of ${file.path}`}>
            {file.lines.map((line, idx) => (
              <div
                key={idx}
                className={
                  line.startsWith("@@")
                    ? "diff-line diff-line--hunk"
                    : line.startsWith("+")
                      ? "diff-line diff-line--plus"
                      : line.startsWith("-")
                        ? "diff-line diff-line--minus"
                        : "diff-line"
                }
              >
                {line}
              </div>
            ))}
          </div>
        </details>
      ))}
    </div>
  );
}

/** Secondary actions behind one small "More" button; closes on pick, outside click or Escape. */
export function MoreActions({ label = "More actions", children }: { label?: string; children: React.ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) ref.current.open = false;
    };
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !ref.current?.open) return;
      e.stopPropagation();
      ref.current.open = false;
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", onEscape, true);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", onEscape, true);
    };
  }, [open]);
  return (
    <details
      ref={ref}
      className="more-actions"
      onToggle={(e) => setOpen(e.currentTarget.open)}
      onClick={(e) => {
        if (ref.current && (e.target as HTMLElement).closest(".more-actions-menu button:not(:disabled), .more-actions-menu a")) {
          ref.current.open = false;
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && ref.current?.open) {
          e.stopPropagation();
          ref.current.open = false;
          ref.current.querySelector("summary")?.focus();
        }
      }}
    >
      <summary className="btn btn--sm more-actions-btn" aria-label={label} title={label}>
        More <Icon name="chevronDown" size={12} />
      </summary>
      <div className="more-actions-menu" role="group" aria-label={label}>
        {children}
      </div>
    </details>
  );
}

/** "‹ Tickets": returns from a drilled-in detail to its list; only shown when the panel is narrow. */
export function BackRow({ label, onBack, className = "work-back" }: { label: string; onBack: () => void; className?: string }) {
  return (
    <button type="button" className={className} onClick={onBack}>
      <Icon name="prev" size={14} />
      <span>{label}</span>
    </button>
  );
}
