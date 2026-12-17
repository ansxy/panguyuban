import React, { useEffect, useMemo, useRef, useState } from "react";
import { openAgentFolder, pickLocalPath } from "./api";
import { VarInput } from "./RequestsControls";
import { buildVariableMap, hasLiteralCredential, searchWorkspaceTree, type VarMap } from "./requests_logic";
import type {
  AuthConfig,
  CollectionMeta,
  CollectionNode,
  FolderMeta,
  FolderNode,
  KeyValueRow,
  RequestSummary,
  WorkspaceTree,
} from "./requests_types";
import type { RequestsState } from "./use_requests";

function basename(path: string): string {
  const clean = path.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean || "Requests";
}

interface SidebarProps {
  requests: RequestsState;
  filterInputRef: React.RefObject<HTMLInputElement>;
  width?: number;
}

type EditingTarget =
  | { kind: "collection"; node: CollectionNode }
  | { kind: "folder"; node: FolderNode };

type CreatingTarget =
  | { kind: "collection" }
  | { kind: "folder"; parentRelPath: string; parentName: string }
  | { kind: "request"; parentRelPath: string; parentName: string };

export function RequestsSidebar({ requests, filterInputRef, width }: SidebarProps) {
  const { workspace, workspaceDir, meta, currentTab, activeEnv, envsDoc } = requests;
  const [filter, setFilter] = useState("");
  const [selectedHitIdx, setSelectedHitIdx] = useState(0);
  const [showFolderSettings, setShowFolderSettings] = useState(false);
  const [dirInput, setDirInput] = useState(workspaceDir);
  const [reloading, setReloading] = useState(false);

  const [editingNode, setEditingNode] = useState<EditingTarget | null>(null);
  const [creating, setCreating] = useState<CreatingTarget | null>(null);
  const [createName, setCreateName] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<{ relPath: string; name: string } | null>(null);

  useEffect(() => {
    setDirInput(workspaceDir);
  }, [workspaceDir]);

  const collapsedSet = useMemo(() => new Set(meta.collapsedIds), [meta.collapsedIds]);
  const hits = useMemo(() => searchWorkspaceTree(workspace, filter), [workspace, filter]);
  const requestHits = useMemo(() => hits.filter((h) => h.kind === "request" && h.summary), [hits]);

  useEffect(() => {
    setSelectedHitIdx(0);
  }, [filter]);

  async function handleReload() {
    setReloading(true);
    try {
      await requests.reloadWorkspace();
    } finally {
      setReloading(false);
    }
  }

  async function handleBrowseDir() {
    const picked = await pickLocalPath("folder");
    if (picked) {
      setDirInput(picked);
      await requests.setWorkspaceDir(picked);
      setShowFolderSettings(false);
    }
  }

  async function submitCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!creating) return;
    const name = createName.trim();
    if (!name) return;
    const target = creating;
    setCreating(null);
    setCreateName("");
    if (target.kind === "collection") await requests.createCollection(name);
    else if (target.kind === "folder") await requests.createFolder(target.parentRelPath, name);
    else await requests.createRequestInFolder(target.parentRelPath, name);
  }

  function renderRequestRow(summary: RequestSummary, depth: number) {
    const isActive = currentTab?.kind === "saved" && currentTab.relPath === summary.relPath;
    return (
      <div
        key={summary.relPath}
        className="req-tree-row req-tree-row--req"
        data-active={isActive || undefined}
        style={{ paddingLeft: `${10 + depth * 14}px` }}
      >
        <button
          type="button"
          className="req-tree-main"
          title={`${summary.method} ${summary.url || summary.name}`}
          onClick={() => requests.openSavedRequest(summary.relPath)}
        >
          <span className="req-method-label" data-method={summary.method}>
            {summary.method}
          </span>
          <span className="req-tree-name">{summary.name}</span>
          {summary.exampleCount > 0 && (
            <span className="req-tree-badge" title={`${summary.exampleCount} saved example(s)`}>
              {summary.exampleCount}
            </span>
          )}
        </button>
        <div className="req-tree-actions">
          <button
            type="button"
            className="req-icon-btn"
            title="Duplicate request"
            aria-label={`Duplicate ${summary.name}`}
            onClick={() => requests.duplicateRequest(summary.relPath)}
          >
            ⧉
          </button>
          <button
            type="button"
            className="req-icon-btn"
            title="Delete request"
            aria-label={`Delete ${summary.name}`}
            onClick={() => setConfirmDelete({ relPath: summary.relPath, name: summary.name })}
          >
            ×
          </button>
        </div>
      </div>
    );
  }

  function renderFolder(folder: FolderNode, depth: number) {
    const collapsed = collapsedSet.has(folder.id);
    return (
      <div key={folder.relPath} className="req-tree-branch">
        <div className="req-tree-row req-tree-row--folder" style={{ paddingLeft: `${10 + depth * 14}px` }}>
          <button
            type="button"
            className="req-tree-main"
            onClick={() => requests.toggleCollapsedId(folder.id)}
          >
            <span className="req-tree-chevron" aria-hidden="true">
              {collapsed ? "▸" : "▾"}
            </span>
            <span className="req-tree-name">{folder.name}</span>
          </button>
          <div className="req-tree-actions">
            <button
              type="button"
              className="req-icon-btn"
              title="New request in folder"
              onClick={() => {
                setCreating({ kind: "request", parentRelPath: folder.relPath, parentName: folder.name });
                setCreateName("");
              }}
            >
              +
            </button>
            <button
              type="button"
              className="req-icon-btn"
              title="New subfolder"
              onClick={() => {
                setCreating({ kind: "folder", parentRelPath: folder.relPath, parentName: folder.name });
                setCreateName("");
              }}
            >
              ▤
            </button>
            <button
              type="button"
              className="req-icon-btn"
              title="Folder settings & auth"
              onClick={() => setEditingNode({ kind: "folder", node: folder })}
            >
              ⚙
            </button>
            <button
              type="button"
              className="req-icon-btn"
              title="Delete folder"
              onClick={() => setConfirmDelete({ relPath: folder.relPath, name: folder.name })}
            >
              ×
            </button>
          </div>
        </div>
        {!collapsed && (
          <>
            {folder.folders.map((sub) => renderFolder(sub, depth + 1))}
            {folder.requests.map((req) => renderRequestRow(req, depth + 1))}
          </>
        )}
      </div>
    );
  }

  return (
    <aside
      className="req-sidebar"
      aria-label="Collections"
      style={width ? { width: `${width}px` } : undefined}
    >
      <div className="req-sidebar-ws">
        <button
          type="button"
          className="req-ws-name"
          title={`Workspace folder: ${workspaceDir}\nClick to change`}
          onClick={() => setShowFolderSettings((v) => !v)}
        >
          <span aria-hidden="true">⌂</span>
          <span>{basename(workspaceDir)}</span>
        </button>
        <div className="req-ws-actions">
          <button
            type="button"
            className="req-icon-btn"
            title="New collection"
            aria-label="New collection"
            onClick={() => {
              setCreating({ kind: "collection" });
              setCreateName("");
            }}
          >
            +
          </button>
          <button
            type="button"
            className="req-icon-btn"
            title="Reload collections from disk (after git pull)"
            aria-label="Reload from disk"
            disabled={reloading}
            onClick={handleReload}
          >
            ↻
          </button>
          <button
            type="button"
            className="req-icon-btn"
            title="Open workspace folder in Finder"
            aria-label="Open in Finder"
            onClick={() => openAgentFolder(workspace.root || workspaceDir).catch(console.error)}
          >
            ↗
          </button>
        </div>
      </div>

      {showFolderSettings && (
        <form
          className="req-ws-config"
          onSubmit={async (e) => {
            e.preventDefault();
            await requests.setWorkspaceDir(dirInput);
            setShowFolderSettings(false);
          }}
        >
          <label className="req-ws-label">Git collections folder</label>
          <div className="req-ws-input-row">
            <input
              className="req-cell"
              value={dirInput}
              spellCheck={false}
              onChange={(e) => setDirInput(e.target.value)}
              placeholder="~/Documents/Panguyuban/Requests"
            />
            <button type="button" className="refresh-btn" onClick={handleBrowseDir}>
              Browse…
            </button>
          </div>
          <div className="req-ws-config-foot">
            <button type="submit" className="btn btn--primary">
              Use folder
            </button>
            <button type="button" className="refresh-btn" onClick={() => setShowFolderSettings(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      <div className="req-sidebar-search">
        <input
          ref={filterInputRef}
          className="req-search-input"
          type="search"
          placeholder="Search folders first, then requests… (/)"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" && requestHits.length > 0) {
              e.preventDefault();
              setSelectedHitIdx((i) => Math.min(requestHits.length - 1, i + 1));
            } else if (e.key === "ArrowUp" && requestHits.length > 0) {
              e.preventDefault();
              setSelectedHitIdx((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter" && requestHits[selectedHitIdx]?.summary) {
              e.preventDefault();
              requests.openSavedRequest(requestHits[selectedHitIdx].summary!.relPath);
            } else if (e.key === "Escape") {
              setFilter("");
            }
          }}
        />
      </div>

      <div className="req-tree" role="tree">
        {filter.trim() ? (
          hits.length === 0 ? (
            <p className="req-sidebar-empty">No folders or requests match “{filter}”.</p>
          ) : (
            <div className="req-search-results">
              {hits.map((hit) => {
                if (hit.kind === "folder") {
                  return (
                    <button
                      key={`f:${hit.relPath}`}
                      type="button"
                      className="req-search-folder"
                      onClick={() => setFilter(`${hit.name} `)}
                      title={`Filter inside ${hit.folderPath}`}
                    >
                      <span aria-hidden="true">▸</span>
                      <span className="req-tree-name">{hit.folderPath}</span>
                    </button>
                  );
                }
                const summary = hit.summary!;
                const rIdx = requestHits.findIndex((r) => r.relPath === hit.relPath);
                return (
                  <button
                    key={`r:${hit.relPath}`}
                    type="button"
                    className="req-search-req"
                    data-selected={rIdx === selectedHitIdx || undefined}
                    onClick={() => requests.openSavedRequest(summary.relPath)}
                  >
                    <span className="req-method-label" data-method={summary.method}>
                      {summary.method}
                    </span>
                    <span className="req-search-req-info">
                      <span className="req-tree-name">{summary.name}</span>
                      <span className="req-search-folder-sub">{summary.folderPath}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          )
        ) : workspace.collections.length === 0 ? (
          <div className="req-sidebar-empty">
            <p>No collections in this folder yet.</p>
            <p className="req-sidebar-hint">Import a Postman collection or click + to create one.</p>
          </div>
        ) : (
          workspace.collections.map((col) => {
            const collapsed = collapsedSet.has(col.id);
            return (
              <div key={col.relPath} className="req-tree-collection">
                <div className="req-tree-row req-tree-row--col">
                  <button
                    type="button"
                    className="req-tree-main"
                    onClick={() => requests.toggleCollapsedId(col.id)}
                  >
                    <span className="req-tree-chevron" aria-hidden="true">
                      {collapsed ? "▸" : "▾"}
                    </span>
                    <span className="req-tree-name">{col.name}</span>
                  </button>
                  <div className="req-tree-actions">
                    <button
                      type="button"
                      className="req-icon-btn"
                      title="New request in collection"
                      onClick={() => {
                        setCreating({ kind: "request", parentRelPath: col.relPath, parentName: col.name });
                        setCreateName("");
                      }}
                    >
                      +
                    </button>
                    <button
                      type="button"
                      className="req-icon-btn"
                      title="New folder in collection"
                      onClick={() => {
                        setCreating({ kind: "folder", parentRelPath: col.relPath, parentName: col.name });
                        setCreateName("");
                      }}
                    >
                      ▤
                    </button>
                    <button
                      type="button"
                      className="req-icon-btn"
                      title="Collection settings, auth & variables"
                      onClick={() => setEditingNode({ kind: "collection", node: col })}
                    >
                      ⚙
                    </button>
                    <button
                      type="button"
                      className="req-icon-btn"
                      title="Delete collection"
                      onClick={() => setConfirmDelete({ relPath: col.relPath, name: col.name })}
                    >
                      ×
                    </button>
                  </div>
                </div>
                {!collapsed && (
                  <>
                    {col.folders.map((folder) => renderFolder(folder, 1))}
                    {col.requests.map((req) => renderRequestRow(req, 1))}
                  </>
                )}
              </div>
            );
          })
        )}
      </div>

      {creating && (
        <div className="req-modal-backdrop" onClick={() => setCreating(null)}>
          <form className="req-modal req-modal--sm" onClick={(e) => e.stopPropagation()} onSubmit={submitCreate}>
            <h3>
              {creating.kind === "collection"
                ? "New Collection"
                : creating.kind === "folder"
                  ? `New Folder in ${creating.parentName}`
                  : `New Request in ${creating.parentName}`}
            </h3>
            <input
              autoFocus
              className="req-cell"
              placeholder={creating.kind === "collection" ? "Collection name" : creating.kind === "folder" ? "Folder name" : "Request name"}
              value={createName}
              onChange={(e) => setCreateName(e.target.value)}
            />
            <div className="req-modal-foot">
              <button type="button" className="refresh-btn" onClick={() => setCreating(null)}>
                Cancel
              </button>
              <button type="submit" className="btn btn--primary" disabled={!createName.trim()}>
                Create
              </button>
            </div>
          </form>
        </div>
      )}

      {confirmDelete && (
        <div className="req-modal-backdrop" onClick={() => setConfirmDelete(null)}>
          <div className="req-modal req-modal--sm" onClick={(e) => e.stopPropagation()}>
            <h3>Delete “{confirmDelete.name}”?</h3>
            <p className="req-note">
              This removes <code>{confirmDelete.relPath}</code> from disk.
            </p>
            <div className="req-modal-foot">
              <button type="button" className="refresh-btn" onClick={() => setConfirmDelete(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn--danger"
                onClick={async () => {
                  const p = confirmDelete.relPath;
                  setConfirmDelete(null);
                  await requests.deleteNode(p);
                }}
              >
                Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {editingNode && (
        <NodeSettingsModal
          target={editingNode}
          vars={buildVariableMap(
            activeEnv,
            editingNode.kind === "collection" ? editingNode.node.variables : [],
            envsDoc.globals
          )}
          onClose={() => setEditingNode(null)}
          onSaveCollection={async (relPath, nextMeta) => {
            await requests.updateCollectionMeta(relPath, nextMeta);
            setEditingNode(null);
          }}
          onSaveFolder={async (relPath, nextMeta) => {
            await requests.updateFolderMeta(relPath, nextMeta);
            setEditingNode(null);
          }}
        />
      )}
    </aside>
  );
}

function NodeSettingsModal(props: {
  target: EditingTarget;
  vars: VarMap;
  onClose: () => void;
  onSaveCollection: (relPath: string, meta: CollectionMeta) => Promise<void>;
  onSaveFolder: (relPath: string, meta: FolderMeta) => Promise<void>;
}) {
  const isCol = props.target.kind === "collection";
  const node = props.target.node;
  const [name, setName] = useState(node.name);
  const [description, setDescription] = useState(node.description ?? "");
  const [auth, setAuth] = useState<AuthConfig>(node.auth ?? { type: isCol ? "none" : "inherit" });
  const [variables, setVariables] = useState<KeyValueRow[]>(
    props.target.kind === "collection" ? props.target.node.variables : []
  );

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (props.target.kind === "collection") {
      await props.onSaveCollection(node.relPath, {
        schemaVersion: 1,
        id: node.id,
        name: name.trim() || node.name,
        ...(description.trim() ? { description: description.trim() } : {}),
        auth,
        variables,
        order: node.order,
        ...(node.scripts ? { scripts: node.scripts } : {}),
      });
    } else {
      await props.onSaveFolder(node.relPath, {
        schemaVersion: 1,
        id: node.id,
        name: name.trim() || node.name,
        ...(description.trim() ? { description: description.trim() } : {}),
        auth,
        order: node.order,
        ...(node.scripts ? { scripts: node.scripts } : {}),
      });
    }
  }

  return (
    <div className="req-modal-backdrop" onClick={props.onClose}>
      <form className="req-modal req-modal--md" onClick={(e) => e.stopPropagation()} onSubmit={save}>
        <h3>{isCol ? "Collection Settings" : "Folder Settings"}</h3>
        <div className="req-field">
          <label>Name</label>
          <input className="req-cell" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="req-field">
          <label>Description</label>
          <textarea
            className="req-body req-body--sm"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Optional notes…"
          />
        </div>
        <div className="req-field">
          <label>Default Auth (inherited by child requests)</label>
          <AuthFields auth={auth} allowInherit={!isCol} vars={props.vars} onChange={setAuth} />
        </div>
        {isCol && (
          <div className="req-field">
            <label>Collection Variables (non-secret defaults committed in git)</label>
            <SimpleKvRows rows={variables} onChange={setVariables} />
          </div>
        )}
        <div className="req-modal-foot">
          <button type="button" className="refresh-btn" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary">
            Save
          </button>
        </div>
      </form>
    </div>
  );
}

export function AuthFields(props: {
  auth: AuthConfig;
  allowInherit: boolean;
  vars: VarMap;
  onChange: (auth: AuthConfig) => void;
}) {
  const { auth, allowInherit, vars, onChange } = props;
  const literalWarn = hasLiteralCredential(auth);

  return (
    <div className="req-auth-box">
      <div className="req-section-head">
        <label>
          Type{" "}
          <select
            className="req-inline-select"
            value={auth.type}
            onChange={(e) => {
              const t = e.target.value;
              if (t === "inherit") onChange({ type: "inherit" });
              else if (t === "none") onChange({ type: "none" });
              else if (t === "bearer") onChange({ type: "bearer", token: "" });
              else if (t === "basic") onChange({ type: "basic", username: "", password: "" });
              else if (t === "apikey") onChange({ type: "apikey", key: "X-API-Key", value: "", addTo: "header" });
            }}
          >
            {allowInherit && <option value="inherit">Inherit from parent</option>}
            <option value="none">No Auth</option>
            <option value="bearer">Bearer Token</option>
            <option value="basic">Basic Auth</option>
            <option value="apikey">API Key</option>
          </select>
        </label>
        {literalWarn && (
          <span className="req-warn-badge">
            Literal credential — consider moving to an environment <code>{"{{var}}"}</code>
          </span>
        )}
      </div>

      {auth.type === "bearer" && (
        <div className="req-field">
          <label>Token</label>
          <VarInput
            vars={vars}
            wrapClassName="req-field-var"
            className="req-cell"
            spellCheck={false}
            placeholder="{{apiToken}}"
            value={auth.token}
            onChange={(e) => onChange({ ...auth, token: e.target.value })}
          />
        </div>
      )}

      {auth.type === "basic" && (
        <div className="req-auth-grid">
          <div className="req-field">
            <label>Username</label>
            <VarInput
              vars={vars}
              wrapClassName="req-field-var"
              className="req-cell"
              spellCheck={false}
              value={auth.username}
              onChange={(e) => onChange({ ...auth, username: e.target.value })}
            />
          </div>
          <div className="req-field">
            <label>Password</label>
            <VarInput
              vars={vars}
              wrapClassName="req-field-var"
              className="req-cell"
              spellCheck={false}
              placeholder="{{password}}"
              value={auth.password}
              onChange={(e) => onChange({ ...auth, password: e.target.value })}
            />
          </div>
        </div>
      )}

      {auth.type === "apikey" && (
        <div className="req-auth-grid">
          <div className="req-field">
            <label>Key</label>
            <VarInput
              vars={vars}
              wrapClassName="req-field-var"
              className="req-cell"
              spellCheck={false}
              value={auth.key}
              onChange={(e) => onChange({ ...auth, key: e.target.value })}
            />
          </div>
          <div className="req-field">
            <label>Value</label>
            <VarInput
              vars={vars}
              wrapClassName="req-field-var"
              className="req-cell"
              spellCheck={false}
              placeholder="{{apiKey}}"
              value={auth.value}
              onChange={(e) => onChange({ ...auth, value: e.target.value })}
            />
          </div>
          <div className="req-field">
            <label>Add to</label>
            <select
              className="req-inline-select"
              value={auth.addTo}
              onChange={(e) => onChange({ ...auth, addTo: e.target.value === "query" ? "query" : "header" })}
            >
              <option value="header">Header</option>
              <option value="query">Query Params</option>
            </select>
          </div>
        </div>
      )}
    </div>
  );
}

function SimpleKvRows({ rows, onChange }: { rows: KeyValueRow[]; onChange: (rows: KeyValueRow[]) => void }) {
  const shown = [...rows, { key: "", value: "", enabled: true }];
  const set = (i: number, change: Partial<KeyValueRow>) =>
    onChange(
      i === rows.length ? [...rows, { ...shown[i], ...change }] : rows.map((r, j) => (j === i ? { ...r, ...change } : r))
    );
  return (
    <div className="req-kv-list">
      {shown.map((row, i) => {
        const blank = i === rows.length;
        return (
          <div className="req-kv" key={i} data-disabled={!row.enabled || undefined}>
            <input
              type="checkbox"
              checked={row.enabled}
              disabled={blank}
              onChange={(e) => set(i, { enabled: e.target.checked })}
            />
            <input
              className="req-cell"
              placeholder="Variable name"
              spellCheck={false}
              value={row.key}
              onChange={(e) => set(i, { key: e.target.value })}
            />
            <input
              className="req-cell"
              placeholder="Default value"
              spellCheck={false}
              value={row.value}
              onChange={(e) => set(i, { value: e.target.value })}
            />
            {blank ? (
              <span />
            ) : (
              <button type="button" className="refresh-btn" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
                ×
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function RequestsQuickJumpModal(props: {
  workspace: WorkspaceTree;
  onSelectRequest: (relPath: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [idx, setIdx] = useState(0);

  const hits = useMemo(() => {
    if (!query.trim()) {
      // Show top folders first, then first 25 requests when empty
      const out: ReturnType<typeof searchWorkspaceTree> = [];
      const walk = (colId: string, folders: FolderNode[], reqs: RequestSummary[], prefix: string) => {
        for (const f of folders) {
          const fp = prefix ? `${prefix} / ${f.name}` : f.name;
          out.push({ kind: "folder", collectionId: colId, folderPath: fp, score: 100, relPath: f.relPath, name: f.name });
          walk(colId, f.folders, f.requests, fp);
        }
        for (const r of reqs) {
          out.push({ kind: "request", collectionId: colId, folderPath: r.folderPath, score: 50, relPath: r.relPath, name: r.name, summary: r });
        }
      };
      for (const c of props.workspace.collections) {
        walk(c.id, c.folders, c.requests, c.name);
      }
      return out.slice(0, 40);
    }
    return searchWorkspaceTree(props.workspace, query).slice(0, 40);
  }, [props.workspace, query]);

  useEffect(() => {
    setIdx(0);
  }, [query]);

  function activate(hit: (typeof hits)[number] | undefined) {
    if (!hit) return;
    if (hit.kind === "folder") {
      setQuery(`${hit.name} `);
      return;
    }
    if (hit.summary) {
      props.onSelectRequest(hit.summary.relPath);
      props.onClose();
    }
  }

  return (
    <div className="req-modal-backdrop" onClick={props.onClose}>
      <div className="req-modal req-modal--quickjump" onClick={(e) => e.stopPropagation()}>
        <input
          autoFocus
          className="req-quickjump-input"
          placeholder="Jump to folder or request… (type folder name first, e.g. payments refund)"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setIdx((i) => Math.min(Math.max(0, hits.length - 1), i + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setIdx((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              activate(hits[idx]);
            } else if (e.key === "Escape") {
              props.onClose();
            }
          }}
        />
        <div className="req-quickjump-list">
          {hits.length === 0 ? (
            <p className="req-sidebar-empty">No matches</p>
          ) : (
            hits.map((hit, i) => (
              <button
                key={`${hit.kind}:${hit.relPath}`}
                type="button"
                className={hit.kind === "folder" ? "req-qj-row req-qj-row--folder" : "req-qj-row"}
                data-selected={i === idx || undefined}
                onMouseEnter={() => setIdx(i)}
                onClick={() => activate(hit)}
              >
                {hit.kind === "folder" ? (
                  <>
                    <span className="req-qj-tag">Folder</span>
                    <span className="req-tree-name">{hit.folderPath}</span>
                  </>
                ) : (
                  <>
                    <span className="req-method-label" data-method={hit.summary!.method}>
                      {hit.summary!.method}
                    </span>
                    <span className="req-tree-name">{hit.summary!.name}</span>
                    <span className="req-search-folder-sub">{hit.folderPath}</span>
                  </>
                )}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
