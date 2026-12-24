import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { pickLocalPath } from "./api";
import { Dialog, ReqResizer, VarInput, VarTextarea } from "./RequestsControls";
import {
  buildCurlCommand,
  buildVariableMap,
  extractPathParamNames,
  prepareOutgoingRequest,
  previewResolvedUrl,
  resolveEffectiveAuth,
  type VarMap,
} from "./requests_logic";
import { RequestsEnvsModal } from "./RequestsEnvsModal";
import { CodeView, RequestsResponse } from "./RequestsResponse";
import { AuthFields, RequestsQuickJumpModal, RequestsSidebar } from "./RequestsSidebar";
import type {
  BodyConfig,
  FolderNode,
  FormDataRow,
  KeyValueRow,
  RequestFile,
  SavedExample,
} from "./requests_types";
import { type OpenTab, type RequestsState, useRequests } from "./use_requests";

export { useRequests };
export type Requests = RequestsState;

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
type RequestSubTab = "params" | "auth" | "headers" | "body" | "examples" | "docs";

function activeRowCount(rows: { enabled: boolean; key: string }[]): number {
  return rows.filter((r) => r.enabled && r.key.trim() !== "").length;
}

function tabLabel(tab: OpenTab): string {
  const n = tab.draft.name?.trim();
  if (n && n !== "Untitled") return n;
  return tab.draft.url.trim().replace(/^https?:\/\//, "") || "Untitled";
}

function collectFolderTargets(
  workspace: RequestsState["workspace"]
): { relPath: string; label: string }[] {
  const out: { relPath: string; label: string }[] = [];
  const walk = (folders: FolderNode[], prefix: string) => {
    for (const f of folders) {
      const label = `${prefix} / ${f.name}`;
      out.push({ relPath: f.relPath, label });
      walk(f.folders, label);
    }
  };
  for (const col of workspace.collections) {
    out.push({ relPath: col.relPath, label: col.name });
    walk(col.folders, col.name);
  }
  return out;
}

export function RequestsView({ requests }: { requests: Requests }) {
  const { currentTab, currentOutcome, currentContext, activeEnv, envsDoc, workspace, meta } = requests;
  const draft = currentTab?.draft;
  const pending = currentOutcome !== undefined && "pending" in currentOutcome;

  const [subTab, setSubTab] = useState<RequestSubTab>("params");
  const [revealPreviewSecrets, setRevealPreviewSecrets] = useState(false);
  const [showEnvsModal, setShowEnvsModal] = useState(false);
  const [showQuickJump, setShowQuickJump] = useState(false);
  const [showImportMenu, setShowImportMenu] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [copiedCurl, setCopiedCurl] = useState(false);

  // Scratch "Save to collection..." modal
  const [saveToModal, setSaveToModal] = useState(false);
  const [saveToName, setSaveToName] = useState("");
  const [saveToDir, setSaveToDir] = useState("");

  // Selected example in Examples sub-tab + diff trigger to response pane
  const [selectedExampleId, setSelectedExampleId] = useState<string | null>(null);
  const [compareExampleId, setCompareExampleId] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement>(null); // display:contents wrapper, only for scoping Cmd+Enter
  const colFileInput = useRef<HTMLInputElement>(null);
  const envFileInput = useRef<HTMLInputElement>(null);
  const importWrapRef = useRef<HTMLDivElement>(null);
  const sidebarFilterRef = useRef<HTMLInputElement>(null);
  const panesRef = useRef<HTMLDivElement>(null);

  // Under 900px (a docked panel, a Space pane) the collections tree is a drawer over the editor and
  // request/response always stack; the saved layout (sidebar shown, side by side) is kept for wide.
  const [narrow, setNarrow] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const resizeObs = useRef<ResizeObserver | null>(null);
  const workbenchRef = useCallback((el: HTMLElement | null) => {
    resizeObs.current?.disconnect();
    if (!el) return;
    resizeObs.current = new ResizeObserver(([entry]) => setNarrow(entry.contentRect.width < 900));
    resizeObs.current.observe(el);
  }, []);
  const sidebarShown = narrow ? drawerOpen : !meta.sidebarCollapsed;
  const toggleSidebar = narrow ? () => setDrawerOpen((v) => !v) : requests.toggleSidebar;
  const split = narrow ? "vertical" : meta.splitLayout;

  const sidebarWidth = meta.sidebarWidth ?? 268;
  const splitRatio = split === "horizontal" ? (meta.splitRatioH ?? 50) : (meta.splitRatioV ?? 50);
  const examplesListWidth = meta.examplesListWidth ?? 200;

  useEffect(() => {
    if (!showImportMenu) return;
    function onPointerDown(e: MouseEvent) {
      if (importWrapRef.current && !importWrapRef.current.contains(e.target as Node)) {
        setShowImportMenu(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setShowImportMenu(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [showImportMenu]);

  const folderTargets = useMemo(() => collectFolderTargets(workspace), [workspace]);

  // The drawer closes once a request opens from it, or on Escape (unless a dialog owns Escape).
  useEffect(() => setDrawerOpen(false), [currentTab?.id]);
  useEffect(() => {
    if (!narrow || !drawerOpen) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !document.querySelector('.req-modal-backdrop [role="dialog"]')) setDrawerOpen(false);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [narrow, drawerOpen]);

  // Global keyboard shortcuts scoped to RequestsView
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      // ponytail: any open Requests Dialog (incl. sidebar-local ones) blocks shortcuts; checked via DOM, no shared state
      const toggleJump = showQuickJump && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k";
      if (!toggleJump && document.querySelector('.req-modal-backdrop [role="dialog"]')) return;
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        // Only from inside this view: other panes in a Space (chat, terminal) own their Cmd+Enter.
        if (e.repeat || !rootRef.current?.contains(e.target as Node)) return;
        e.preventDefault();
        if (pending) requests.cancelCurrent();
        else if (draft?.url.trim()) requests.sendCurrent();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setShowQuickJump((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (!currentTab) return;
        if (currentTab.kind === "saved") {
          requests.saveCurrentTab();
        } else {
          setSaveToName(currentTab.draft.name === "Untitled" ? "" : currentTab.draft.name);
          setSaveToDir(folderTargets[0]?.relPath ?? "");
          setSaveToModal(true);
        }
      } else if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const el = document.activeElement as HTMLElement | null;
        const tag = el?.tagName;
        if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT" && !el?.isContentEditable && el?.getAttribute("role") !== "textbox") {
          e.preventDefault();
          if (!sidebarShown) toggleSidebar();
          window.setTimeout(() => sidebarFilterRef.current?.focus(), 0);
        }
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [currentTab, folderTargets, sidebarShown, toggleSidebar, requests, pending, draft?.url, showQuickJump]);

  const varMap = useMemo<VarMap>(
    () => buildVariableMap(activeEnv, currentContext.collection?.variables ?? [], envsDoc.globals),
    [activeEnv, currentContext.collection, envsDoc.globals]
  );

  const effectiveAuth = useMemo(() => {
    if (!draft) return { auth: { type: "none" as const }, inheritedFrom: null };
    return resolveEffectiveAuth(draft.auth, currentContext.ancestors);
  }, [draft, currentContext.ancestors]);

  const urlPreview = useMemo(() => {
    if (!draft) return { url: "", unresolved: [], hasTemplates: false };
    return previewResolvedUrl(
      draft,
      activeEnv,
      currentContext.collection?.variables ?? [],
      envsDoc.globals,
      !revealPreviewSecrets
    );
  }, [draft, activeEnv, currentContext.collection, envsDoc.globals, revealPreviewSecrets]);

  const detectedPathNames = useMemo(() => (draft ? extractPathParamNames(draft.url) : []), [draft]);

  // Sync detected :pathParam keys with existing pathParams rows for editing
  const mergedPathParams = useMemo<KeyValueRow[]>(() => {
    if (!draft) return [];
    const existing = draft.pathParams ?? [];
    const byKey = new Map(existing.map((r) => [r.key, r]));
    const result: KeyValueRow[] = [...existing];
    for (const name of detectedPathNames) {
      if (!byKey.has(name)) result.push({ key: name, value: "", enabled: true });
    }
    return result;
  }, [draft, detectedPathNames]);

  if (!requests.loaded || !draft) {
    return (
      <p className="req-empty" role={requests.loadError ? "alert" : undefined}>
        {requests.loadError ? `Could not read saved requests: ${requests.loadError}` : "Loading requests…"}
      </p>
    );
  }

  const subCounts: Record<RequestSubTab, number> = {
    params: activeRowCount(draft.params) + activeRowCount(draft.pathParams ?? []),
    auth: effectiveAuth.auth.type === "none" ? 0 : 1,
    headers: activeRowCount(draft.headers),
    body: draft.body.mode === "none" ? 0 : 1,
    examples: draft.examples.length,
    docs: draft.description?.trim() || draft.scripts ? 1 : 0,
  };

  function handleCopyCurl() {
    if (!draft) return;
    const prepared = prepareOutgoingRequest(
      draft,
      activeEnv,
      currentContext.collection?.variables ?? [],
      envsDoc.globals,
      currentContext.ancestors
    );
    const cmd = buildCurlCommand(prepared);
    navigator.clipboard?.writeText(cmd).catch(() => {});
    setCopiedCurl(true);
    window.setTimeout(() => setCopiedCurl(false), 1500);
  }

  function handleSaveClick() {
    if (currentTab.kind === "saved") {
      requests.saveCurrentTab();
    } else {
      setSaveToName(draft.name === "Untitled" ? "" : draft.name);
      setSaveToDir(folderTargets[0]?.relPath ?? "");
      setSaveToModal(true);
    }
  }

  function formatRawJson() {
    if (draft.body.mode !== "raw") return;
    try {
      const formatted = JSON.stringify(JSON.parse(draft.body.raw), null, 2);
      requests.updateCurrentDraft({ body: { ...draft.body, raw: formatted } });
    } catch {
      /* invalid JSON: leave untouched */
    }
  }

  const selectedExample: SavedExample | null =
    draft.examples.find((e) => e.id === selectedExampleId) ?? draft.examples[0] ?? null;

  return (
    <div ref={rootRef} className="req-scope" style={{ display: "contents" }}>
      <div className="tabbar req-topbar" role="toolbar" aria-label="Request tabs">
        <button
          type="button"
          className="tab-add"
          title={sidebarShown ? "Hide collections sidebar" : "Show collections sidebar"}
          aria-label="Toggle collections sidebar"
          aria-expanded={sidebarShown}
          onClick={toggleSidebar}
        >
          {sidebarShown ? "◂" : "▸"}
        </button>

        <div className="req-tabs-scroll">
          {requests.tabs.map((tab) => {
            const isCurrent = tab.id === currentTab.id;
            return (
              <div key={tab.id} className="tab" data-current={isCurrent || undefined}>
                <button
                  type="button"
                  className="tab-main req-tab"
                  aria-pressed={isCurrent}
                  title={tab.relPath || tab.draft.url}
                  onClick={() => requests.selectTab(tab.id)}
                >
                  <span className="req-method-label" data-method={tab.draft.method}>
                    {tab.draft.method}
                  </span>
                  <span className="req-tab-text">{tabLabel(tab)}</span>
                  {tab.dirty && (
                    <span className="req-dirty-dot" title="Unsaved changes (⌘S)">
                      •
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className="tab-close"
                  aria-label={`Close ${tabLabel(tab)}`}
                  onClick={() => requests.closeTab(tab.id)}
                >
                  ×
                </button>
              </div>
            );
          })}
          <button
            type="button"
            className="tab-add"
            aria-label="New scratch request tab"
            title="New request tab"
            onClick={requests.openScratchTab}
          >
            +
          </button>
        </div>

        <span className="tabbar-spacer" />

        {importError && (
          <span className="req-error req-topbar-err" role="alert" title={importError}>
            <span className="req-topbar-err-text">{importError}</span>
            <button
              type="button"
              className="req-icon-btn"
              aria-label="Dismiss import error"
              onClick={() => setImportError(null)}
            >
              ×
            </button>
          </span>
        )}
        {requests.notice && <span className="req-notice">{requests.notice}</span>}

        <button
          type="button"
          className="tab-add tab-toggle"
          title="Quick jump (⌘K)"
          onClick={() => setShowQuickJump(true)}
        >
          ⌘K
        </button>

        {!narrow && (
          <button
            type="button"
            className="tab-add tab-toggle"
            title={meta.splitLayout === "vertical" ? "Switch to side-by-side layout" : "Switch to top/bottom layout"}
            onClick={requests.toggleSplitLayout}
          >
            {meta.splitLayout === "vertical" ? "◫" : "⊟"}
          </button>
        )}

        <div
          className="req-env-switcher"
          data-color={activeEnv?.color ?? "none"}
          data-protected={activeEnv?.isProtected || undefined}
        >
          <span className="req-env-dot" data-color={activeEnv?.color ?? "none"} />
          {activeEnv?.isProtected && (
            <span className="req-shield" title="Protected environment">
              ⚑
            </span>
          )}
          <select
            aria-label="Active environment"
            value={envsDoc.activeId ?? ""}
            onChange={(e) => requests.setActiveEnv(e.target.value || null)}
          >
            <option value="">No Environment</option>
            {envsDoc.environments.map((env) => (
              <option key={env.id} value={env.id}>
                {env.isProtected ? `⚑ ${env.name}` : env.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="req-env-manage-btn"
            title="Manage environments & globals"
            onClick={() => setShowEnvsModal(true)}
          >
            ⚙
          </button>
        </div>

        <div className="req-import-wrap" ref={importWrapRef}>
          <button
            type="button"
            className="tab-add tab-toggle"
            aria-expanded={showImportMenu}
            aria-haspopup="menu"
            onClick={() => setShowImportMenu((v) => !v)}
          >
            <span aria-hidden="true">⇣</span>
            Import
          </button>
          {showImportMenu && (
            <div className="req-dropdown" role="menu">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setShowImportMenu(false);
                  colFileInput.current?.click();
                }}
              >
                Postman Collection (.json)
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setShowImportMenu(false);
                  envFileInput.current?.click();
                }}
              >
                Postman Environment (.json)
              </button>
            </div>
          )}
        </div>

        <input
          ref={colFileInput}
          type="file"
          accept=".json,application/json"
          hidden
          onChange={async (e) => {
            const input = e.currentTarget;
            const file = input.files?.[0];
            if (!file) {
              input.value = "";
              return;
            }
            try {
              setImportError(null);
              await requests.importPostmanCollectionText(await file.text());
            } catch (err) {
              setImportError(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
            } finally {
              input.value = "";
            }
          }}
        />
        <input
          ref={envFileInput}
          type="file"
          accept=".json,application/json"
          hidden
          onChange={async (e) => {
            const input = e.currentTarget;
            const file = input.files?.[0];
            if (!file) {
              input.value = "";
              return;
            }
            try {
              setImportError(null);
              await requests.importPostmanEnvironmentText(await file.text());
            } catch (err) {
              setImportError(`${file.name}: ${err instanceof Error ? err.message : String(err)}`);
            } finally {
              input.value = "";
            }
          }}
        />
      </div>

      <main ref={workbenchRef} className="main-stage main-stage--single req-workbench" data-narrow={narrow || undefined}>
        {sidebarShown && narrow && (
          <>
            <button
              type="button"
              className="req-drawer-scrim"
              aria-label="Close collections sidebar"
              tabIndex={-1}
              onClick={() => setDrawerOpen(false)}
            />
            <RequestsSidebar requests={requests} filterInputRef={sidebarFilterRef} width={Math.min(sidebarWidth, 320)} />
          </>
        )}
        {sidebarShown && !narrow && (
          <>
            <RequestsSidebar requests={requests} filterInputRef={sidebarFilterRef} width={sidebarWidth} />
            <ReqResizer
              orientation="vertical"
              label="Resize collections sidebar"
              value={sidebarWidth}
              min={180}
              max={520}
              defaultValue={268}
              onChange={(w) => requests.updateLayout({ sidebarWidth: w })}
            />
          </>
        )}

        <section className="req-stage" data-split={split} aria-label="HTTP request">
          {activeEnv?.isProtected && (
            <div className="req-protected-banner">
              <strong>⚑ Protected environment: {activeEnv.name}</strong>
              <span>POST / PUT / PATCH / DELETE requests require confirmation before sending.</span>
            </div>
          )}

          {currentTab.externalDrift && (
            <div className="req-drift-banner">
              <span>This request changed on disk (e.g. from git pull).</span>
              <div>
                <button
                  type="button"
                  className="refresh-btn"
                  onClick={() => requests.reloadTabFromDisk(currentTab.id)}
                >
                  Reload from disk
                </button>
                <button
                  type="button"
                  className="refresh-btn"
                  onClick={() => requests.saveCurrentTab(true)}
                >
                  Overwrite disk
                </button>
              </div>
            </div>
          )}

          <div className="req-panes" ref={panesRef} data-split={split}>
            <form
              className="req-request"
              style={{ flexBasis: `${splitRatio}%` }}
              onSubmit={(e) => {
                e.preventDefault();
                if (pending) requests.cancelCurrent();
                else requests.sendCurrent();
              }}
            >
              <div className="req-line">
                <div className="req-target">
                  <select
                    aria-label="Method"
                    data-method={draft.method}
                    value={draft.method}
                    onChange={(e) => requests.updateCurrentDraft({ method: e.target.value })}
                  >
                    {METHODS.map((m) => (
                      <option key={m}>{m}</option>
                    ))}
                  </select>
                  <VarInput
                    vars={varMap}
                    highlightPathParams
                    pathParams={draft.pathParams}
                    wrapClassName="req-url-var"
                    aria-label="URL"
                    placeholder="https://{{baseUrl}}/v1/endpoint"
                    spellCheck={false}
                    value={draft.url}
                    onChange={(e) => requests.updateCurrentDraft({ url: e.target.value })}
                  />
                </div>
                {pending ? (
                  <button type="button" className="btn btn--danger req-send" onClick={requests.cancelCurrent}>
                    Cancel
                  </button>
                ) : (
                  <button
                    type="submit"
                    className="btn btn--primary req-send"
                    disabled={!draft.url.trim()}
                  >
                    Send
                  </button>
                )}
                <button
                  type="button"
                  className="btn req-bar-btn"
                  title={currentTab.kind === "saved" ? "Save changes (⌘S)" : "Save to a collection (⌘S)"}
                  onClick={handleSaveClick}
                >
                  {currentTab.kind === "saved" ? (currentTab.dirty ? "Save •" : "Saved") : "Save to…"}
                </button>
                <button
                  type="button"
                  className="btn req-bar-btn"
                  title="Copy resolved request as curl command"
                  disabled={!draft.url.trim()}
                  onClick={handleCopyCurl}
                >
                  {copiedCurl ? "Copied cURL" : "cURL"}
                </button>
              </div>

              {urlPreview.hasTemplates && (
                <div className="req-url-preview">
                  <span className="req-url-preview-label">Resolved:</span>
                  <code className="req-url-preview-val">{urlPreview.url}</code>
                  {urlPreview.unresolved.length > 0 && (
                    <span className="req-warn-badge">
                      Unresolved: {urlPreview.unresolved.join(", ")}
                    </span>
                  )}
                  <button
                    type="button"
                    className="req-icon-btn"
                    title={revealPreviewSecrets ? "Mask secrets in preview" : "Reveal secrets in preview"}
                    onClick={() => setRevealPreviewSecrets((v) => !v)}
                  >
                    {revealPreviewSecrets ? "◉" : "◎"}
                  </button>
                </div>
              )}

              <div className="req-subtabs" role="tablist" aria-label="Request parts">
                {(["params", "auth", "headers", "body", "examples", "docs"] as const).map((key) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    className="req-subtab"
                    aria-selected={subTab === key}
                    onClick={() => setSubTab(key)}
                  >
                    {
                      {
                        params: "Params",
                        auth: "Auth",
                        headers: "Headers",
                        body: "Body",
                        examples: "Examples",
                        docs: "Docs",
                      }[key]
                    }
                    {subCounts[key] > 0 && <span className="req-subtab-count">{subCounts[key]}</span>}
                  </button>
                ))}
              </div>

              <div className="req-panel" role="tabpanel">
                {subTab === "params" && (
                  <>
                    {(detectedPathNames.length > 0 || (draft.pathParams?.length ?? 0) > 0) && (
                      <KeyValueEditor
                        title="Path Variables (:param)"
                        noun="Variable"
                        rows={mergedPathParams}
                        vars={varMap}
                        onChange={(pathParams) => requests.updateCurrentDraft({ pathParams })}
                      />
                    )}
                    <KeyValueEditor
                      title="Query Parameters"
                      noun="Parameter"
                      rows={draft.params}
                      vars={varMap}
                      onChange={(params) => requests.updateCurrentDraft({ params })}
                    />
                  </>
                )}

                {subTab === "auth" && (
                  <div className="req-auth-panel">
                    {draft.auth.type === "inherit" && (
                      <p className="req-note">
                        {effectiveAuth.inheritedFrom
                          ? `Inheriting ${effectiveAuth.auth.type.toUpperCase()} auth from “${effectiveAuth.inheritedFrom}”.`
                          : "No parent folder or collection defines auth (sending without auth)."}
                      </p>
                    )}
                    <AuthFields
                      auth={draft.auth}
                      allowInherit={true}
                      vars={varMap}
                      onChange={(auth) => requests.updateCurrentDraft({ auth })}
                    />
                  </div>
                )}

                {subTab === "headers" && (
                  <KeyValueEditor
                    title="Headers"
                    noun="Header"
                    rows={draft.headers}
                    vars={varMap}
                    onChange={(headers) => requests.updateCurrentDraft({ headers })}
                  />
                )}

                {subTab === "body" && (
                  <BodyEditor
                    body={draft.body}
                    vars={varMap}
                    onChange={(body) => requests.updateCurrentDraft({ body })}
                    onFormatJson={formatRawJson}
                  />
                )}

                {subTab === "examples" && (
                  <ExamplesPanel
                    examples={draft.examples}
                    selected={selectedExample}
                    listWidth={examplesListWidth}
                    onResizeList={(w) => requests.updateLayout({ examplesListWidth: w })}
                    onSelect={setSelectedExampleId}
                    onCompare={(id) => setCompareExampleId(id)}
                    onDelete={(id) => requests.deleteExampleOnCurrent(id)}
                  />
                )}

                {subTab === "docs" && (
                  <div className="req-docs-panel">
                    <div className="req-field">
                      <label>Request Name</label>
                      <input
                        className="req-cell"
                        value={draft.name}
                        onChange={(e) => requests.updateCurrentDraft({ name: e.target.value })}
                      />
                    </div>
                    <div className="req-field">
                      <label>Description</label>
                      <textarea
                        className="req-body req-body--sm"
                        placeholder="Notes about this endpoint…"
                        value={draft.description ?? ""}
                        onChange={(e) => requests.updateCurrentDraft({ description: e.target.value })}
                      />
                    </div>
                    {draft.scripts && (
                      <div className="req-field">
                        <label>Preserved Postman Scripts (read-only, kept intact on disk)</label>
                        {draft.scripts.prerequest && (
                          <pre className="req-script-box">
                            {"// Pre-request\n" + draft.scripts.prerequest.join("\n")}
                          </pre>
                        )}
                        {draft.scripts.test && (
                          <pre className="req-script-box">
                            {"// Post-response / Tests\n" + draft.scripts.test.join("\n")}
                          </pre>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </form>

            <ReqResizer
              orientation={split === "horizontal" ? "vertical" : "horizontal"}
              label="Resize request and response panes"
              value={splitRatio}
              min={15}
              max={85}
              defaultValue={50}
              containerRef={panesRef}
              onChange={(next) =>
                requests.updateLayout(
                  split === "horizontal" ? { splitRatioH: next } : { splitRatioV: next }
                )
              }
            />

            <RequestsResponse
              key={currentTab.id}
              draft={draft}
              outcome={currentOutcome}
              previousResponse={requests.previousResponse}
              activeEnv={activeEnv}
              globals={envsDoc.globals}
              compareExampleId={compareExampleId}
              onClearCompareExample={() => setCompareExampleId(null)}
              onCancel={requests.cancelCurrent}
              onRetry={requests.sendCurrent}
              onSaveExample={requests.saveExampleOnCurrent}
              onExtractToEnv={requests.upsertEnvVariable}
            />
          </div>
        </section>
      </main>

      {showEnvsModal && (
        <RequestsEnvsModal
          doc={envsDoc}
          providerName={requests.envProviderName}
          onSave={requests.saveEnvsDoc}
          onImportPostmanEnv={requests.importPostmanEnvironmentText}
          onClose={() => setShowEnvsModal(false)}
        />
      )}

      {showQuickJump && (
        <RequestsQuickJumpModal
          workspace={workspace}
          onSelectRequest={(relPath) => requests.openSavedRequest(relPath)}
          onClose={() => setShowQuickJump(false)}
        />
      )}

      {saveToModal && (
        <Dialog onClose={() => setSaveToModal(false)} className="req-modal req-modal--sm" onSubmit={async (e) => {
              e.preventDefault();
              if (!saveToDir) return;
              await requests.promoteScratchToCollection(saveToDir, saveToName || "Untitled Request");
              setSaveToModal(false);
            }}>
            <h3>Save Request to Collection</h3>
            {folderTargets.length === 0 ? (
              <p className="req-note">Create or import a collection in the sidebar first.</p>
            ) : (
              <>
                <div className="req-field">
                  <label>Request name</label>
                  <input
                    autoFocus
                    className="req-cell"
                    value={saveToName}
                    placeholder="e.g. Get User Profile"
                    onChange={(e) => setSaveToName(e.target.value)}
                  />
                </div>
                <div className="req-field">
                  <label>Destination folder</label>
                  <select
                    className="req-cell"
                    value={saveToDir}
                    onChange={(e) => setSaveToDir(e.target.value)}
                  >
                    {folderTargets.map((t) => (
                      <option key={t.relPath} value={t.relPath}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            )}
            <div className="req-modal-foot">
              <button type="button" className="refresh-btn" onClick={() => setSaveToModal(false)}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn--primary"
                disabled={folderTargets.length === 0 || !saveToDir}
              >
                Save
              </button>
            </div>
        </Dialog>
      )}

      {requests.pendingConfirm && (
        <Dialog onClose={() => requests.resolveConfirm(false)} className="req-modal req-modal--sm">
            <h3>Confirm Request on Protected Environment</h3>
            <p className="req-warn-banner">
              Environment: <strong>{requests.pendingConfirm.envName}</strong>
            </p>
            <p className="req-note">
              You are about to send <strong>{requests.pendingConfirm.method}</strong> to:
            </p>
            <code className="req-confirm-url">{requests.pendingConfirm.url}</code>
            <div className="req-modal-foot">
              <button type="button" className="refresh-btn" onClick={() => requests.resolveConfirm(false)}>
                Cancel
              </button>
              <button type="button" className="btn btn--danger" onClick={() => requests.resolveConfirm(true)}>
                Send {requests.pendingConfirm.method}
              </button>
            </div>
        </Dialog>
      )}

      {requests.pendingConflict && (
        <Dialog onClose={() => requests.resolveConflict("cancel")} className="req-modal req-modal--sm">
            <h3>File Changed on Disk</h3>
            <p className="req-note">{requests.pendingConflict.message}</p>
            <div className="req-modal-foot">
              <button type="button" className="refresh-btn" onClick={() => requests.resolveConflict("cancel")}>
                Cancel
              </button>
              <button type="button" className="refresh-btn" onClick={() => requests.resolveConflict("reload")}>
                Reload from disk
              </button>
              <button type="button" className="btn btn--danger" onClick={() => requests.resolveConflict("overwrite")}>
                Overwrite disk
              </button>
            </div>
        </Dialog>
      )}

      {requests.pendingImportCollision && (
        <Dialog onClose={() => requests.resolveImportCollision("cancel")} className="req-modal req-modal--sm">
            <h3>Collection “{requests.pendingImportCollision.collectionName}” Already Exists</h3>
            <p className="req-note">
              Folder <code>{requests.pendingImportCollision.slug}</code> already exists in your workspace.
            </p>
            <div className="req-modal-foot">
              <button
                type="button"
                className="refresh-btn"
                onClick={() => requests.resolveImportCollision("cancel")}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn--danger"
                onClick={async () => {
                  try {
                    await requests.resolveImportCollision("replace");
                  } catch (err) {
                    setImportError(err instanceof Error ? err.message : String(err));
                  }
                }}
              >
                Replace existing
              </button>
              <button
                type="button"
                className="btn btn--primary"
                onClick={async () => {
                  try {
                    await requests.resolveImportCollision("copy");
                  } catch (err) {
                    setImportError(err instanceof Error ? err.message : String(err));
                  }
                }}
              >
                Import as copy
              </button>
            </div>
        </Dialog>
      )}

      {requests.pendingCloseDirty && (
        <Dialog onClose={() => requests.setPendingCloseDirty(null)} className="req-modal req-modal--sm">
            <h3>Unsaved Changes in “{requests.pendingCloseDirty.name}”</h3>
            <p className="req-note">Save your edits to disk before closing this tab?</p>
            <div className="req-modal-foot">
              <button type="button" className="refresh-btn" onClick={() => requests.setPendingCloseDirty(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="refresh-btn"
                onClick={() => requests.forceCloseTab(requests.pendingCloseDirty!.tabId)}
              >
                Discard
              </button>
              <button
                type="button"
                className="btn btn--primary"
                onClick={async () => {
                  const id = requests.pendingCloseDirty!.tabId;
                  const saved = await requests.saveTabById(id);
                  if (saved) requests.forceCloseTab(id);
                }}
              >
                Save & Close
              </button>
            </div>
        </Dialog>
      )}
    </div>
  );
}

function KeyValueEditor(props: {
  title: string;
  noun: string;
  rows: KeyValueRow[];
  vars: VarMap;
  onChange: (rows: KeyValueRow[]) => void;
}) {
  const { rows, vars, onChange } = props;
  const shown = [...rows, { key: "", value: "", enabled: true }];
  const set = (i: number, change: Partial<KeyValueRow>) =>
    onChange(
      i === rows.length
        ? [...rows, { ...shown[i], ...change }]
        : rows.map((r, j) => (j === i ? { ...r, ...change } : r))
    );

  return (
    <>
      <div className="req-section-head">
        <span>{props.title}</span>
        <button type="button" className="refresh-btn" disabled={rows.length === 0} onClick={() => onChange([])}>
          Clear all
        </button>
      </div>
      {shown.map((row, i) => {
        const blank = i === rows.length;
        return (
          <div className="req-kv" key={i} data-disabled={!row.enabled || undefined}>
            <input
              type="checkbox"
              aria-label={`Enable ${props.noun.toLowerCase()} ${i + 1}`}
              checked={row.enabled}
              disabled={blank}
              onChange={(e) => set(i, { enabled: e.target.checked })}
            />
            <VarInput
              vars={vars}
              wrapClassName="req-kv-var"
              className="req-cell"
              aria-label={`${props.noun} ${i + 1} name`}
              placeholder={`${props.noun} ${i + 1}`}
              spellCheck={false}
              value={row.key}
              onChange={(e) => set(i, { key: e.target.value })}
            />
            <VarInput
              vars={vars}
              wrapClassName="req-kv-var"
              className="req-cell"
              aria-label={`${props.noun} ${i + 1} value`}
              placeholder={`Value ${i + 1}`}
              spellCheck={false}
              value={row.value}
              onChange={(e) => set(i, { value: e.target.value })}
            />
            {blank ? (
              <span />
            ) : (
              <button
                type="button"
                className="refresh-btn"
                aria-label={`Remove ${props.noun.toLowerCase()} ${i + 1}`}
                onClick={() => onChange(rows.filter((_, j) => j !== i))}
              >
                ×
              </button>
            )}
          </div>
        );
      })}
    </>
  );
}

function BodyEditor(props: {
  body: BodyConfig;
  vars: VarMap;
  onChange: (body: BodyConfig) => void;
  onFormatJson: () => void;
}) {
  const { body, vars, onChange, onFormatJson } = props;
  const gqlRef = useRef<HTMLDivElement>(null);
  const [gqlRatio, setGqlRatio] = useState(50);

  function switchMode(mode: BodyConfig["mode"]) {
    if (mode === body.mode) return;
    if (mode === "none") onChange({ mode: "none" });
    else if (mode === "raw") onChange({ mode: "raw", language: "json", raw: "" });
    else if (mode === "urlencoded") onChange({ mode: "urlencoded", rows: [] });
    else if (mode === "formdata") onChange({ mode: "formdata", rows: [] });
    else if (mode === "graphql") onChange({ mode: "graphql", query: "", variables: "" });
  }

  return (
    <>
      <div className="req-section-head">
        <div className="req-body-modes">
          {(["none", "raw", "urlencoded", "formdata", "graphql"] as const).map((m) => (
            <button
              key={m}
              type="button"
              className="req-mode-pill"
              data-active={body.mode === m || undefined}
              onClick={() => switchMode(m)}
            >
              {
                {
                  none: "None",
                  raw: "Raw",
                  urlencoded: "x-www-form-urlencoded",
                  formdata: "form-data",
                  graphql: "GraphQL",
                }[m]
              }
            </button>
          ))}
        </div>
        {body.mode === "raw" && (
          <div className="req-body-raw-tools">
            <select
              className="req-inline-select"
              value={body.language}
              onChange={(e) =>
                onChange({
                  ...body,
                  language: e.target.value as "json" | "xml" | "text",
                })
              }
            >
              <option value="json">JSON</option>
              <option value="xml">XML</option>
              <option value="text">Text</option>
            </select>
            {body.language === "json" && (
              <button type="button" className="refresh-btn" onClick={onFormatJson}>
                Format JSON
              </button>
            )}
          </div>
        )}
      </div>

      {body.mode === "none" && <p className="req-note">This request does not have a body.</p>}

      {body.mode === "raw" && (
        <VarTextarea
          vars={vars}
          syntax={body.language === "json" ? "json" : undefined}
          className="req-body"
          aria-label="Raw request body"
          spellCheck={false}
          placeholder="Raw request body (⌘↵ to send)"
          value={body.raw}
          onChange={(e) => onChange({ ...body, raw: e.target.value })}
        />
      )}

      {body.mode === "urlencoded" && (
        <KeyValueEditor
          title="Form URL-Encoded Fields"
          noun="Field"
          rows={body.rows}
          vars={vars}
          onChange={(rows) => onChange({ mode: "urlencoded", rows })}
        />
      )}

      {body.mode === "formdata" && (
        <FormDataEditor
          rows={body.rows}
          vars={vars}
          onChange={(rows) => onChange({ mode: "formdata", rows })}
        />
      )}

      {body.mode === "graphql" && (
        <div className="req-gql-grid" ref={gqlRef}>
          <div className="req-field req-gql-pane" style={{ flexBasis: `${gqlRatio}%` }}>
            <label>Query</label>
            <VarTextarea
              vars={vars}
              className="req-body"
              spellCheck={false}
              placeholder="query { ... }"
              value={body.query}
              onChange={(e) => onChange({ ...body, query: e.target.value })}
            />
          </div>
          <ReqResizer
            orientation="vertical"
            label="Resize GraphQL query and variables"
            value={gqlRatio}
            min={20}
            max={80}
            defaultValue={50}
            containerRef={gqlRef}
            onChange={setGqlRatio}
          />
          <div className="req-field req-gql-pane req-gql-pane--grow">
            <label>Variables (JSON)</label>
            <VarTextarea
              vars={vars}
              syntax="json"
              className="req-body"
              spellCheck={false}
              placeholder='{"id": "{{userId}}"}'
              value={body.variables}
              onChange={(e) => onChange({ ...body, variables: e.target.value })}
            />
          </div>
        </div>
      )}
    </>
  );
}

function FormDataEditor(props: {
  rows: FormDataRow[];
  vars: VarMap;
  onChange: (rows: FormDataRow[]) => void;
}) {
  const { rows, vars, onChange } = props;
  const shown: FormDataRow[] = [...rows, { key: "", value: "", kind: "text", enabled: true }];
  const set = (i: number, change: Partial<FormDataRow>) =>
    onChange(
      i === rows.length
        ? [...rows, { ...shown[i], ...change }]
        : rows.map((r, j) => (j === i ? { ...r, ...change } : r))
    );

  return (
    <>
      {shown.map((row, i) => {
        const blank = i === rows.length;
        return (
          <div className="req-kv req-kv--formdata" key={i} data-disabled={!row.enabled || undefined}>
            <input
              type="checkbox"
              checked={row.enabled}
              disabled={blank}
              onChange={(e) => set(i, { enabled: e.target.checked })}
            />
            <VarInput
              vars={vars}
              wrapClassName="req-kv-var"
              className="req-cell"
              placeholder={`Field ${i + 1}`}
              spellCheck={false}
              value={row.key}
              onChange={(e) => set(i, { key: e.target.value })}
            />
            <select
              className="req-cell req-kind-select"
              value={row.kind}
              onChange={(e) => set(i, { kind: e.target.value === "file" ? "file" : "text" })}
            >
              <option value="text">Text</option>
              <option value="file">File</option>
            </select>
            <div className="req-formdata-val">
              <VarInput
                vars={vars}
                wrapClassName="req-formdata-var"
                className="req-cell"
                placeholder={row.kind === "file" ? "~/path/to/file.png or {{filePath}}" : "Value"}
                spellCheck={false}
                value={row.value}
                onChange={(e) => set(i, { value: e.target.value })}
              />
              {row.kind === "file" && (
                <button
                  type="button"
                  className="refresh-btn"
                  onClick={async () => {
                    const picked = await pickLocalPath("file");
                    if (picked) set(i, { value: picked });
                  }}
                >
                  Browse…
                </button>
              )}
            </div>
            {blank ? (
              <span />
            ) : (
              <button
                type="button"
                className="refresh-btn"
                onClick={() => onChange(rows.filter((_, j) => j !== i))}
              >
                ×
              </button>
            )}
          </div>
        );
      })}
    </>
  );
}

function ExamplesPanel(props: {
  examples: SavedExample[];
  selected: SavedExample | null;
  listWidth: number;
  onResizeList: (width: number) => void;
  onSelect: (id: string) => void;
  onCompare: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  const [exTab, setExTab] = useState<"body" | "headers">("body");

  if (props.examples.length === 0) {
    return (
      <p className="req-note">
        No saved examples yet. Import a Postman collection with examples, or send a request and click{" "}
        <strong>Save example</strong>.
      </p>
    );
  }
  const ex = props.selected ?? props.examples[0];
  let pretty = ex.body;
  try {
    pretty = JSON.stringify(JSON.parse(ex.body.replace(/^\uFEFF/, "")), null, 2);
  } catch {
    /* non-JSON body */
  }
  const tone = ex.status < 300 ? "ok" : ex.status < 400 ? "redirect" : "bad";

  return (
    <div className="req-examples-split">
      <div className="req-examples-list" style={{ width: `${props.listWidth}px` }}>
        {props.examples.map((item) => (
          <button
            key={item.id}
            type="button"
            className="req-example-item"
            data-active={item.id === ex.id || undefined}
            onClick={() => props.onSelect(item.id)}
          >
            <span
              className="req-example-status"
              data-tone={item.status < 300 ? "ok" : item.status < 400 ? "redirect" : "bad"}
            >
              {item.status}
            </span>
            <span className="req-tree-name">{item.name}</span>
          </button>
        ))}
      </div>
      <ReqResizer
        orientation="vertical"
        label="Resize saved examples list"
        value={props.listWidth}
        min={140}
        max={420}
        defaultValue={200}
        onChange={props.onResizeList}
      />
      <div className="req-example-detail">
        <div className="req-section-head">
          <span>
            <strong data-tone={tone}>
              {ex.status} {ex.statusText}
            </strong>{" "}
            — {ex.name}
          </span>
          <div className="req-res-actions">
            <button type="button" className="refresh-btn" onClick={() => props.onCompare(ex.id)}>
              Diff vs live
            </button>
            <button type="button" className="refresh-btn" onClick={() => props.onDelete(ex.id)}>
              Delete
            </button>
          </div>
        </div>
        {ex.originalRequest && (
          <div className="req-url-preview">
            <span className="req-method-label" data-method={ex.originalRequest.method}>
              {ex.originalRequest.method}
            </span>
            <code className="req-url-preview-val">{ex.originalRequest.url}</code>
          </div>
        )}
        <div className="req-subtabs" role="tablist" aria-label="Example parts">
          <button
            type="button"
            role="tab"
            className="req-subtab"
            aria-selected={exTab === "body"}
            onClick={() => setExTab("body")}
          >
            Body
          </button>
          <button
            type="button"
            role="tab"
            className="req-subtab"
            aria-selected={exTab === "headers"}
            onClick={() => setExTab("headers")}
          >
            Headers<span className="req-subtab-count">{ex.headers.length}</span>
          </button>
        </div>
        {exTab === "body" ? (
          <CodeView text={pretty} />
        ) : (
          <div className="req-panel">
            {ex.headers.length === 0 ? (
              <p className="req-note">No saved headers.</p>
            ) : (
              ex.headers.map((h, i) => (
                <div className="req-kv req-kv--read" key={i}>
                  <span className="req-cell">{h.key}</span>
                  <span className="req-cell">{h.value}</span>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}
