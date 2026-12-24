import React, { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { tokenColor } from "./theme";
import { duration } from "./Agents";
import { type AgentSession, TermInfo, termClose, termInfo, termOpen, termOpenTarget, termRead, termResize, termWrite } from "./api";
import { findPathLinks } from "./term_links";

const INFO_POLL_MS = 1_500;

/**
 * One terminal pane running the user's default shell, with a header naming the
 * foreground program and folder. The shell ends when the pane unmounts; when
 * the shell exits on its own, the pane closes.
 */
export function TerminalView(props: {
  cwd: string;
  /** A command typed into the shell once, when it opens. */
  run?: string;
  /** The tmux session this pane shows; one is made and reported via `onSession` when absent. */
  session?: string;
  onSession?: (name: string) => void;
  focused: boolean;
  onFocus: () => void;
  /** The shell's folder and foreground process, so the space can follow it and save it. */
  onInfo: (info: TermInfo) => void;
  onSplit: (dir: "row" | "col") => void;
  /** The agent whose process group runs in this pane, if any. */
  agent?: AgentSession;
  zoomed?: boolean;
  onZoom?: () => void;
  onClose: () => void;
  onHeaderPointerDown?: (e: React.PointerEvent) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const [id, setId] = useState<number | null>(null);
  const [info, setInfo] = useState<TermInfo | null>(null);
  // The read loop and poll outlive renders; always call the latest handlers.
  const ranRef = useRef(false);
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;
  const onInfoRef = useRef(props.onInfo);
  onInfoRef.current = props.onInfo;
  const sessionRef = useRef(props.session);
  const fresh = !sessionRef.current;
  if (fresh) sessionRef.current = crypto.randomUUID();
  useEffect(() => {
    if (fresh) props.onSession?.(sessionRef.current!);
  }, []);
  const cwdRef = useRef(props.cwd);
  cwdRef.current = info?.cwd || props.cwd;

  useEffect(() => {
    const host = hostRef.current!;
    const theme = () => ({
      background: tokenColor("--color-paper-3"),
      foreground: tokenColor("--color-ink"),
      cursor: tokenColor("--color-accent"),
      selectionBackground: tokenColor("--color-accent-soft"),
    });
    const term = new Terminal({
      fontFamily: '"JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace',
      fontSize: 13,
      cursorBlink: true,
      theme: theme(),
      // OSC 8 hyperlinks (http/https/file); xterm's default uses window.open, which the webview ignores.
      linkHandler: { activate: (_e, url) => void termOpenTarget(url, cwdRef.current) },
    });
    const onTheme = () => (term.options.theme = theme());
    window.addEventListener("panguyuban:theme", onTheme);
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon((_e, url) => void termOpenTarget(url, cwdRef.current)));
    const pathLinks = term.registerLinkProvider({
      provideLinks(bufferLineNumber, callback) {
        const line = term.buffer.active.getLine(bufferLineNumber - 1)?.translateToString(true) ?? "";
        const matches = findPathLinks(line);
        if (matches.length === 0) return callback(undefined);
        callback(
          matches.map((m) => ({
            text: m.text,
            range: {
              start: { x: m.start + 1, y: bufferLineNumber },
              end: { x: m.end, y: bufferLineNumber },
            },
            activate: () => void termOpenTarget(m.text, cwdRef.current),
          }))
        );
      },
    });
    term.open(host);
    if (host.clientWidth > 0) fit.fit();
    // webfont loads async; re-measure once it is ready
    document.fonts.ready.then(() => host.clientWidth > 0 && fit.fit());
    termRef.current = term;

    let opened: number | null = null;
    let attached = false;
    let disposed = false;
    let resolvePendingWrite: (() => void) | null = null;

    const writeChunk = (data: Uint8Array) =>
      new Promise<void>((resolve) => {
        if (disposed) return resolve();
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          if (resolvePendingWrite === done) resolvePendingWrite = null;
          resolve();
        };
        resolvePendingWrite = done;
        try {
          term.write(data, done);
        } catch {
          done();
        }
      });

    (async () => {
      try {
        const res = await termOpen(term.cols, term.rows, props.cwd, sessionRef.current);
        opened = res.id;
        attached = res.attached;
      } catch (err) {
        term.write(`\x1b[31m${String(err)}\x1b[0m\r\n`);
        return;
      }
      if (disposed) return void termClose(opened);
      setId(opened);
      if (attached) {
        // The agent kept running: nothing to type, just have tmux redraw at this size.
        termResize(opened, term.cols, term.rows);
      } else if (props.run && !ranRef.current) {
        ranRef.current = true;
        termWrite(opened, props.run + "\r");
      }
      for (;;) {
        let chunk: ArrayBuffer;
        try {
          chunk = await termRead(opened);
        } catch (err) {
          if (disposed) return;
          const msg = String(err);
          if (msg.includes("terminal is closed")) break;
          await writeChunk(new TextEncoder().encode(`\r\n\x1b[33m[terminal read error: ${msg}]\x1b[0m\r\n`));
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }
        if (disposed) return;
        if (chunk.byteLength === 0) break;
        await writeChunk(new Uint8Array(chunk));
        if (disposed) return;
      }
      termClose(opened);
      onCloseRef.current();
    })();

    const input = term.onData((data) => {
      if (opened !== null) termWrite(opened, data);
    });
    const resize = term.onResize(({ cols, rows }) => {
      if (opened !== null) termResize(opened, cols, rows);
    });
    // Hidden panes measure 0 wide; fitting then would shrink the shell to nothing.
    const observer = new ResizeObserver(() => {
      if (host.clientWidth > 0) fit.fit();
    });
    observer.observe(host);

    return () => {
      disposed = true;
      resolvePendingWrite?.();
      window.removeEventListener("panguyuban:theme", onTheme);
      observer.disconnect();
      input.dispose();
      resize.dispose();
      pathLinks.dispose();
      if (opened !== null) termClose(opened);
      term.dispose();
      termRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (props.focused) termRef.current?.focus();
  }, [props.focused]);

  // Header text and the space's name follow the shell, so poll even while hidden.
  useEffect(() => {
    if (id === null) return;
    const poll = () =>
      termInfo(id).then((next) => {
        setInfo(next);
        onInfoRef.current(next);
      }, () => {});
    poll();
    const timer = setInterval(poll, INFO_POLL_MS);
    return () => clearInterval(timer);
  }, [id]);

  return (
    <div className="term-pane" data-focused={props.focused || undefined} data-waiting={props.agent?.status === "waiting" || undefined} onMouseDown={props.onFocus}>
      <div
        className="term-pane-head"
        data-draggable={props.onHeaderPointerDown ? "true" : undefined}
        onPointerDown={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          props.onHeaderPointerDown?.(e);
        }}
      >
        <span className="term-pane-dot" data-state={props.agent?.status} aria-hidden="true" />
        <span className="term-pane-cmd">{props.agent ? "claude" : info?.command || "shell"}</span>
        <span className="term-pane-cwd">
          {props.agent && props.agent.status !== "idle"
            ? `${props.agent.status === "waiting" ? "waiting" : "working"} ${duration(Date.now() - props.agent.status_since_ms)}`
            : (info?.cwd || props.cwd).replace(/^\/(Users|home)\/[^/]+/, "~")}
        </span>
        <span className="term-pane-tools">
          <button type="button" className="refresh-btn term-pane-split" title="Split right (⌘D)" aria-label="Split right" onClick={() => props.onSplit("row")}>
            ◧
          </button>
          <button type="button" className="refresh-btn term-pane-split" title="Split down (⇧⌘D)" aria-label="Split down" onClick={() => props.onSplit("col")}>
            ⬒
          </button>
          {props.onZoom && (
            <button
              type="button"
              className="refresh-btn"
              aria-pressed={props.zoomed}
              title={props.zoomed ? "Restore panes (⇧⌘↩)" : "Zoom pane (⇧⌘↩)"}
              aria-label={props.zoomed ? "Restore panes" : "Zoom pane"}
              onClick={props.onZoom}
            >
              {props.zoomed ? "⤡" : "⤢"}
            </button>
          )}
          <button type="button" className="refresh-btn" title="Close pane" aria-label="Close pane" onClick={props.onClose}>
            ×
          </button>
        </span>
      </div>
      <div ref={hostRef} className="terminal-host" />
    </div>
  );
}
