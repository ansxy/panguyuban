import React, { useEffect, useMemo, useRef, useState } from "react";
import type { HttpResponse } from "./api";
import {
  collectActiveSecrets,
  computeLineDiff,
  extractJsonPaths,
  isLikelyJson,
  redactExampleCapture,
  redactOriginalRequest,
  redactText,
  tokenizeJson,
} from "./requests_logic";
import type { EnvironmentConfig, EnvVariable, RequestFile, SavedExample } from "./requests_types";
import type { RequestOutcome } from "./use_requests";
import { Dialog } from "./RequestsControls";

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function prettyBody(body: string, truncated: boolean): string {
  if (truncated) return body;
  try {
    return JSON.stringify(JSON.parse(body.replace(/^\uFEFF/, "")), null, 2);
  } catch {
    return body;
  }
}

interface Props {
  draft: RequestFile;
  outcome: RequestOutcome | undefined;
  previousResponse: HttpResponse | undefined;
  activeEnv: EnvironmentConfig | null;
  globals: EnvVariable[];
  compareExampleId: string | null;
  onClearCompareExample: () => void;
  onCancel: () => void;
  onRetry: () => void;
  onSaveExample: (example: SavedExample) => Promise<void>;
  onExtractToEnv: (key: string, value: string, secret?: boolean) => Promise<void>;
}

export function RequestsResponse({
  draft,
  outcome,
  previousResponse,
  activeEnv,
  globals,
  compareExampleId,
  onClearCompareExample,
  onCancel,
  onRetry,
  onSaveExample,
  onExtractToEnv,
}: Props) {
  const [tab, setTab] = useState<"body" | "headers">("body");
  const [formatMode, setFormatMode] = useState<"pretty" | "raw">("pretty");
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);

  // In-response lightweight search (line-jump without inflating DOM)
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [matchIdx, setMatchIdx] = useState(0);
  const codeContainerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Diff mode ("off" | "prev" | exampleId)
  const [diffTarget, setDiffTarget] = useState<string>("off");

  // Save as example modal
  const [saveModal, setSaveModal] = useState<{
    name: string;
    body: string;
    headers: SavedExample["headers"];
    redactedCount: number;
    status: number;
    statusText: string;
  } | null>(null);

  // Extract JSON path → env var popover
  const [extractOpen, setExtractOpen] = useState(false);
  const [extractFilter, setExtractFilter] = useState("");
  const [extractVarName, setExtractVarName] = useState("");
  const [extractSelectedVal, setExtractSelectedVal] = useState<string | null>(null);

  useEffect(() => {
    if (compareExampleId) {
      setDiffTarget(compareExampleId);
      setTab("body");
    }
  }, [compareExampleId]);

  const res = outcome && "response" in outcome ? outcome.response : null;
  const usedSecretValues = outcome && "response" in outcome ? outcome.usedSecretValues : [];
  const allActiveSecrets = useMemo(
    () => collectActiveSecrets(activeEnv, globals, usedSecretValues),
    [activeEnv, globals, usedSecretValues]
  );
  const safeFinalUrl = useMemo(
    () => (res?.final_url ? redactText(res.final_url, allActiveSecrets) : ""),
    [res?.final_url, allActiveSecrets]
  );

  const displayText = useMemo(() => {
    if (!res) return "";
    return formatMode === "pretty" ? prettyBody(res.body, res.truncated) : res.body;
  }, [res, formatMode]);

  const lines = useMemo(() => displayText.split("\n"), [displayText]);

  const matchedLines = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q || !res) return [];
    const hits: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(q)) hits.push(i);
    }
    return hits;
  }, [lines, searchQuery, res]);

  useEffect(() => {
    setMatchIdx(0);
  }, [searchQuery, displayText]);

  const responseContentType = useMemo(() => {
    if (!res) return null;
    const hit = res.headers.find(([k]) => k.toLowerCase() === "content-type");
    return hit ? hit[1] : null;
  }, [res]);

  // Why "Pretty" is showing raw text: body looks like JSON but could not be formatted.
  const jsonNote = useMemo(() => {
    if (!res || formatMode !== "pretty" || displayText !== res.body) return null;
    const t = res.body.replace(/^\uFEFF/, "").trimStart();
    if (!/json/i.test(responseContentType ?? "") && t[0] !== "{" && t[0] !== "[") return null;
    if (res.truncated) return "Truncated — showing raw";
    try {
      JSON.parse(t);
      return null; // already pretty
    } catch {
      return "Not valid JSON — showing raw";
    }
  }, [res, formatMode, displayText, responseContentType]);

  useEffect(() => {
    if (matchedLines.length === 0 || !codeContainerRef.current) return;
    const lineNum = matchedLines[Math.min(matchIdx, matchedLines.length - 1)];
    const lineHeight = parseFloat(getComputedStyle(codeContainerRef.current).lineHeight) || 21.45;
    codeContainerRef.current.scrollTo({ top: Math.max(0, lineNum * lineHeight - 60), behavior: "smooth" });
  }, [matchIdx, matchedLines]);

  const jsonPaths = useMemo(() => {
    if (!res || res.truncated) return [];
    return extractJsonPaths(res.body);
  }, [res]);

  const filteredPaths = useMemo(() => {
    const q = extractFilter.trim().toLowerCase();
    if (!q) return jsonPaths;
    return jsonPaths.filter((p) => p.path.toLowerCase().includes(q) || p.preview.toLowerCase().includes(q));
  }, [jsonPaths, extractFilter]);

  const diffLines = useMemo(() => {
    if (!res || diffTarget === "off") return null;
    let baselineText: string | null = null;
    if (diffTarget === "prev" && previousResponse) {
      baselineText = prettyBody(previousResponse.body, previousResponse.truncated);
    } else {
      const ex = draft.examples.find((e) => e.id === diffTarget);
      if (ex) baselineText = prettyBody(ex.body, false);
    }
    if (baselineText === null) return null;
    return computeLineDiff(baselineText, prettyBody(res.body, res.truncated));
  }, [res, diffTarget, previousResponse, draft.examples]);

  function openSaveExample() {
    if (!res) return;
    const redacted = redactExampleCapture(
      { status: res.status, statusText: res.status_text, headers: res.headers, body: res.body },
      allActiveSecrets
    );
    setSaveModal({
      name: `${res.status} ${res.status_text || "Response"}`.trim(),
      body: prettyBody(redacted.body, res.truncated),
      headers: redacted.headers,
      redactedCount: redacted.redactedCount,
      status: res.status,
      statusText: res.status_text,
    });
  }

  async function confirmSaveExample(e: React.FormEvent) {
    e.preventDefault();
    if (!saveModal) return;
    const originalBody = draft.body.mode === "raw" ? draft.body.raw : undefined;
    const safeOriginal = redactOriginalRequest(
      {
        method: draft.method,
        url: draft.url,
        headers: draft.headers.filter((h) => h.key.trim() !== ""),
        ...(originalBody !== undefined ? { body: originalBody } : {}),
      },
      allActiveSecrets
    );
    const example: SavedExample = {
      id: crypto.randomUUID(),
      name: saveModal.name.trim() || `${saveModal.status} Response`,
      // Always store unexpanded {{var}} template with sensitive headers & secrets scrubbed
      originalRequest: safeOriginal,
      status: saveModal.status,
      statusText: saveModal.statusText,
      headers: saveModal.headers,
      body: saveModal.body,
    };
    setSaveModal(null);
    await onSaveExample(example);
  }

  if (!outcome) {
    return (
      <div className="req-response req-empty" aria-live="polite">
        <dl className="req-shortcuts">
          <dt>Send request</dt>
          <dd>
            <kbd>⌘</kbd>
            <kbd>↵</kbd>
          </dd>
          <dt>Quick jump (folder → request)</dt>
          <dd>
            <kbd>⌘</kbd>
            <kbd>K</kbd>
          </dd>
          <dt>Save request</dt>
          <dd>
            <kbd>⌘</kbd>
            <kbd>S</kbd>
          </dd>
          <dt>Close tab</dt>
          <dd>
            <kbd>⌘</kbd>
            <kbd>W</kbd>
          </dd>
          <dt>Search response</dt>
          <dd>
            <kbd>⌘</kbd>
            <kbd>F</kbd>
          </dd>
        </dl>
      </div>
    );
  }

  if ("pending" in outcome) {
    return (
      <div className="req-response req-empty" aria-live="polite">
        <p>Sending request…</p>
        <button type="button" className="refresh-btn" onClick={onCancel}>
          Cancel request
        </button>
      </div>
    );
  }

  if ("error" in outcome) {
    return (
      <div className="req-response req-empty" aria-live="polite">
        <strong>Request did not complete</strong>
        <p className="req-error">{outcome.error}</p>
        {/\{\{[^}]+\}\}/.test(outcome.error) && (
          <p className="req-note">Hint: a {"{{variable}}"} is unresolved. Pick an environment or define it in Environments.</p>
        )}
        {/timed? ?out/i.test(outcome.error) && (
          <p className="req-note">Hint: the server did not answer in time. Check the URL and your network, then retry.</p>
        )}
        <button type="button" className="refresh-btn" onClick={onRetry}>
          Retry
        </button>
      </div>
    );
  }

  const tone = res!.status < 300 ? "ok" : res!.status < 400 ? "redirect" : "bad";

  return (
    <div
      className="req-response"
      aria-live="polite"
      tabIndex={-1}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
          e.preventDefault();
          e.stopPropagation();
          setSearchOpen(true);
          window.setTimeout(() => searchInputRef.current?.focus(), 0);
        }
      }}
    >
      <div className="req-status">
        <span>
          Status: <strong data-tone={tone}>{res!.status} • {res!.status_text || "—"}</strong>
        </span>
        <span>
          Time: <strong data-tone={tone}>{res!.elapsed_ms} ms</strong>
        </span>
        <span>
          Size: <strong data-tone={tone}>{formatSize(res!.size)}</strong>
        </span>
        {res!.truncated && <span className="req-warn-badge">Body capped at 2 MB</span>}
        <span className="req-status-spacer" />
        <div className="req-res-actions">
          <button
            type="button"
            className="refresh-btn"
            onClick={() => {
              setSearchOpen((v) => !v);
              window.setTimeout(() => searchInputRef.current?.focus(), 0);
            }}
          >
            Search
          </button>
          <button
            type="button"
            className="refresh-btn"
            onClick={() => setFormatMode((m) => (m === "pretty" ? "raw" : "pretty"))}
          >
            {formatMode === "pretty" ? "Pretty" : "Raw"}
          </button>
          <button type="button" className="refresh-btn" onClick={() => setWrap((w) => !w)}>
            {wrap ? "Unwrap" : "Wrap"}
          </button>
          <button
            type="button"
            className="refresh-btn"
            onClick={() => {
              navigator.clipboard?.writeText(displayText).catch(() => {});
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1500);
            }}
          >
            {copied ? "Copied" : "Copy"}
          </button>
          <button type="button" className="refresh-btn" onClick={openSaveExample}>
            Save example
          </button>
          {jsonPaths.length > 0 && (
            <button
              type="button"
              className="refresh-btn"
              onClick={() => {
                setExtractOpen((v) => !v);
                setExtractSelectedVal(null);
              }}
            >
              Extract → env
            </button>
          )}
          {(previousResponse || draft.examples.length > 0) && (
            <select
              className="req-inline-select req-diff-select"
              aria-label="Diff response against"
              value={diffTarget}
              onChange={(e) => {
                setDiffTarget(e.target.value);
                if (e.target.value === "off") onClearCompareExample();
              }}
            >
              <option value="off">Diff: Off</option>
              {previousResponse && <option value="prev">Diff vs Previous response</option>}
              {draft.examples.map((ex) => (
                <option key={ex.id} value={ex.id}>
                  Diff vs Example: {ex.name}
                </option>
              ))}
            </select>
          )}
        </div>
      </div>

      {searchOpen && (
        <div className="req-res-search">
          <input
            ref={searchInputRef}
            className="req-cell"
            placeholder="Find in response (line jump)…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && matchedLines.length > 0) {
                e.preventDefault();
                setMatchIdx((i) => (e.shiftKey ? (i - 1 + matchedLines.length) % matchedLines.length : (i + 1) % matchedLines.length));
              } else if (e.key === "Escape") {
                setSearchOpen(false);
                setSearchQuery("");
              }
            }}
          />
          <span className="req-note">
            {searchQuery.trim()
              ? matchedLines.length > 0
                ? `${matchIdx + 1} / ${matchedLines.length} lines (line ${matchedLines[matchIdx] + 1})`
                : "0 matches"
              : "Type to search"}
          </span>
          <button
            type="button"
            className="refresh-btn"
            disabled={matchedLines.length === 0}
            onClick={() => setMatchIdx((i) => (i - 1 + matchedLines.length) % matchedLines.length)}
          >
            ↑
          </button>
          <button
            type="button"
            className="refresh-btn"
            disabled={matchedLines.length === 0}
            onClick={() => setMatchIdx((i) => (i + 1) % matchedLines.length)}
          >
            ↓
          </button>
          <button
            type="button"
            className="refresh-btn"
            onClick={() => {
              setSearchOpen(false);
              setSearchQuery("");
            }}
          >
            ×
          </button>
        </div>
      )}

      {extractOpen && (
        <div className="req-extract-bar">
          <div className="req-extract-head">
            <strong>
              Extract JSON value → {activeEnv ? `Env: ${activeEnv.name}` : "Globals"}
            </strong>
            <input
              className="req-cell"
              placeholder="Filter JSON paths (e.g. token, id)…"
              value={extractFilter}
              onChange={(e) => setExtractFilter(e.target.value)}
            />
            <button type="button" className="refresh-btn" onClick={() => setExtractOpen(false)}>
              ×
            </button>
          </div>
          <div className="req-extract-list">
            {filteredPaths.slice(0, 25).map((p) => (
              <button
                key={p.path}
                type="button"
                className="req-extract-row"
                data-selected={extractSelectedVal === p.value || undefined}
                onClick={() => {
                  setExtractSelectedVal(p.value);
                  const lastSeg = p.path.split(".").pop()?.replace(/\[\d+\]/g, "") || "value";
                  setExtractVarName(lastSeg);
                }}
              >
                <span className="req-extract-path">{p.path}</span>
                <span className="req-extract-val">{p.preview}</span>
              </button>
            ))}
          </div>
          {extractSelectedVal !== null && (
            <form
              className="req-extract-apply"
              onSubmit={async (e) => {
                e.preventDefault();
                if (!extractVarName.trim()) return;
                await onExtractToEnv(extractVarName.trim(), extractSelectedVal, /token|secret|key|pass/i.test(extractVarName));
                setExtractOpen(false);
              }}
            >
              <input
                className="req-cell"
                placeholder="Variable name"
                value={extractVarName}
                onChange={(e) => setExtractVarName(e.target.value)}
              />
              <button type="submit" className="btn btn--primary">
                Save variable
              </button>
            </form>
          )}
        </div>
      )}

      <div className="req-subtabs" role="tablist" aria-label="Response parts">
        <button
          type="button"
          role="tab"
          className="req-subtab"
          aria-selected={tab === "body"}
          onClick={() => setTab("body")}
        >
          Response Body
        </button>
        <button
          type="button"
          role="tab"
          className="req-subtab"
          aria-selected={tab === "headers"}
          onClick={() => setTab("headers")}
        >
          Headers<span className="req-subtab-count">{res!.headers.length}</span>
        </button>
        {safeFinalUrl && (
          <span className="req-final-url" title={safeFinalUrl}>
            {safeFinalUrl}
          </span>
        )}
      </div>

      {tab === "body" ? (
        diffLines ? (
          <div className="req-diff-view" role="tabpanel">
            {diffLines.map((line, i) => (
              <div key={i} className="req-diff-line" data-kind={line.kind}>
                <span className="req-diff-sign">{line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}</span>
                <span>{line.text}</span>
              </div>
            ))}
          </div>
        ) : (
          <>
          {jsonNote && (
            <p className="req-note" role="status">
              {jsonNote}
            </p>
          )}
          <CodeView
            text={displayText}
            wrap={wrap}
            contentType={responseContentType}
            containerRef={codeContainerRef}
          />
          </>
        )
      ) : (
        <div className="req-panel" role="tabpanel">
          {res!.headers.map(([name, value], i) => (
            <div className="req-kv req-kv--read" key={i}>
              <span className="req-cell">{name}</span>
              <span className="req-cell">{value}</span>
            </div>
          ))}
        </div>
      )}

      {saveModal && (
        <Dialog onClose={() => setSaveModal(null)} className="req-modal req-modal--md" onSubmit={confirmSaveExample}>
            <h3>Save Response as Example</h3>
            {activeEnv?.isProtected && (
              <p className="req-warn-banner">
                Captured from Protected environment “{activeEnv.name}” — review the body carefully before committing to git.
              </p>
            )}
            <p className="req-note">
              Original request keeps your unexpanded <code>{"{{var}}"}</code> template.{" "}
              {saveModal.redactedCount > 0
                ? `${saveModal.redactedCount} secret/auth value(s) auto-redacted to [REDACTED].`
                : "Authorization and Set-Cookie headers are automatically redacted."}
            </p>
            <div className="req-field">
              <label>Example name</label>
              <input
                autoFocus
                className="req-cell"
                value={saveModal.name}
                onChange={(e) => setSaveModal({ ...saveModal, name: e.target.value })}
              />
            </div>
            <div className="req-field">
              <label>Saved body (editable before writing to git)</label>
              <textarea
                className="req-body"
                spellCheck={false}
                value={saveModal.body}
                onChange={(e) => setSaveModal({ ...saveModal, body: e.target.value })}
              />
            </div>
            <div className="req-modal-foot">
              <button type="button" className="refresh-btn" onClick={() => setSaveModal(null)}>
                Cancel
              </button>
              <button type="submit" className="btn btn--primary">
                Save example
              </button>
            </div>
        </Dialog>
      )}
    </div>
  );
}

/** Line numbers stay one text node beside the body; JSON <= 200 KB gets syntax colors. */
export function CodeView({
  text,
  wrap = false,
  contentType,
  containerRef,
}: {
  text: string;
  wrap?: boolean;
  contentType?: string | null;
  containerRef?: React.RefObject<HTMLDivElement>;
}) {
  const lineCount = text.split("\n").length;
  const gutter = useMemo(() => Array.from({ length: lineCount }, (_, i) => i + 1).join("\n"), [lineCount]);
  const jsonTokens = useMemo(
    () => (isLikelyJson(text, contentType) ? tokenizeJson(text) : null),
    [text, contentType]
  );

  return (
    <div
      className="req-code"
      data-wrap={wrap || undefined}
      data-syntax={jsonTokens ? "json" : undefined}
      ref={containerRef}
      role="tabpanel"
    >
      <pre className="req-gutter" aria-hidden="true">
        {gutter}
      </pre>
      <pre className="req-code-text">
        {jsonTokens
          ? jsonTokens.map((tok, i) =>
              tok.kind === "plain" ? (
                <React.Fragment key={i}>{tok.text}</React.Fragment>
              ) : (
                <span key={i} className="req-json-tok" data-json={tok.kind}>
                  {tok.text}
                </span>
              )
            )
          : text}
      </pre>
    </div>
  );
}
