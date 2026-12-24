import React, { useEffect, useMemo, useState } from "react";
import {
  folderReadFile,
  knowledgeListDocs,
  openAgentFolder,
  pickLocalPath,
  type KnowledgeDocEntry,
  type PlaneProject,
} from "./api";
import { usePersisted } from "./persisted";
import {
  buildKnowledgeProjects,
  EMPTY_PREFS,
  filterProjectDocs,
  filterProjectNotes,
  folderProjectId,
  formatDocSize,
  isSafeLinkUrl,
  joinProjectPath,
  normalizeFolderPath,
  notesForProject,
  parseKnowledgeNotes,
  parseKnowledgePrefs,
  parseMarkdownBlocks,
  planeProjectId,
  type KnowledgeNote,
  type KnowledgeNoteKind,
  type KnowledgePrefs,
  type KnowledgeProject,
} from "./knowledge_logic";
import { BackRow, Icon, MoreActions } from "./ui";

type ProjectFilter = "all" | "pinned" | "folders" | "plane";
type ItemFilter = "all" | "docs" | "notes";
type SelectedItem =
  | { kind: "doc"; relPath: string }
  | { kind: "note"; id: string }
  | null;

const NOTE_KINDS: { value: KnowledgeNoteKind; label: string }[] = [
  { value: "note", label: "Note" },
  { value: "decision", label: "Decision" },
  { value: "runbook", label: "Runbook" },
  { value: "command", label: "Command" },
];

function formatUpdated(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function makeNoteId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `note-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Safe inline markdown renderer for bold, italic, inline code, and links. */
function renderInline(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last) out.push(text.slice(last, match.index));
    const token = match[0];
    if (token.startsWith("`")) {
      out.push(<code key={key++} className="kb-inline-code">{token.slice(1, -1)}</code>);
    } else if (token.startsWith("**")) {
      out.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("*")) {
      out.push(<em key={key++}>{token.slice(1, -1)}</em>);
    } else {
      const linkMatch = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (linkMatch && isSafeLinkUrl(linkMatch[2])) {
        out.push(
          <a key={key++} href={linkMatch[2]} target="_blank" rel="noreferrer" className="kb-md-link">
            {linkMatch[1]}
          </a>
        );
      } else {
        out.push(token);
      }
    }
    last = pattern.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function MarkdownPreview({ source }: { source: string }) {
  const blocks = useMemo(() => parseMarkdownBlocks(source), [source]);
  if (blocks.length === 0) {
    return <p className="kb-empty-inline">Nothing written yet.</p>;
  }
  return (
    <article className="kb-md">
      {blocks.map((block, idx) => {
        switch (block.type) {
          case "heading": {
            const Tag = (`h${Math.min(4, Math.max(1, block.level))}` as "h1" | "h2" | "h3" | "h4");
            return <Tag key={idx}>{renderInline(block.text)}</Tag>;
          }
          case "code":
            return (
              <pre key={idx} className="kb-md-pre">
                {block.lang && <span className="kb-md-lang">{block.lang}</span>}
                <code>{block.code}</code>
              </pre>
            );
          case "quote":
            return (
              <blockquote key={idx}>
                {block.lines.map((line, i) => (
                  <p key={i}>{renderInline(line)}</p>
                ))}
              </blockquote>
            );
          case "list": {
            const ListTag = block.ordered ? "ol" : "ul";
            return (
              <ListTag key={idx}>
                {block.items.map((item, i) => (
                  <li key={i}>{renderInline(item)}</li>
                ))}
              </ListTag>
            );
          }
          case "hr":
            return <hr key={idx} />;
          case "table":
            return (
              <div key={idx} className="kb-md-table-wrap">
                <table>
                  <thead>
                    <tr>
                      {block.headers.map((h, i) => (
                        <th key={i}>{renderInline(h)}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, ri) => (
                      <tr key={ri}>
                        {row.map((cell, ci) => (
                          <td key={ci}>{renderInline(cell)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case "paragraph":
            return <p key={idx}>{renderInline(block.text)}</p>;
        }
      })}
    </article>
  );
}

export interface KnowledgeViewProps {
  discoveredFolders: string[];
  planeProjects: PlaneProject[];
  onOpenInSpaces?: (folder: string) => void;
}

export function KnowledgeView({
  discoveredFolders,
  planeProjects,
  onOpenInSpaces,
}: KnowledgeViewProps) {
  const [prefs, setPrefs] = usePersisted<KnowledgePrefs>(
    "knowledge_prefs",
    "",
    parseKnowledgePrefs,
    EMPTY_PREFS
  );
  const [notes, setNotes, notesLoaded] = usePersisted<KnowledgeNote[]>(
    "knowledge_notes",
    "",
    parseKnowledgeNotes,
    []
  );

  const [projectQuery, setProjectQuery] = useState("");
  const [projectFilter, setProjectFilter] = useState<ProjectFilter>("all");
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);

  const [itemQuery, setItemQuery] = useState("");
  const [itemFilter, setItemFilter] = useState<ItemFilter>("all");
  const [selected, setSelected] = useState<SelectedItem>(null);
  // Narrow panel: one column at a time (projects › items › document); wide shows all three.
  const [pane, setPane] = useState<"projects" | "items" | "detail">("items");

  const [docs, setDocs] = useState<KnowledgeDocEntry[]>([]);
  const [docsLoading, setDocsLoading] = useState(false);
  const [docsError, setDocsError] = useState<string | null>(null);
  const [docsNonce, setDocsNonce] = useState(0);

  const [docContent, setDocContent] = useState("");
  const [docContentLoading, setDocContentLoading] = useState(false);
  const [docContentError, setDocContentError] = useState<string | null>(null);
  const [docMode, setDocMode] = useState<"preview" | "raw">("preview");
  const [noteMode, setNoteMode] = useState<"edit" | "preview">("edit");
  const [copiedMsg, setCopiedMsg] = useState<string | null>(null);

  const projects = useMemo(
    () => buildKnowledgeProjects({ discoveredFolders, prefs, planeProjects }),
    [discoveredFolders, prefs, planeProjects]
  );

  const noteCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const n of notes) {
      counts.set(n.projectId, (counts.get(n.projectId) ?? 0) + 1);
    }
    return counts;
  }, [notes]);

  const visibleProjects = useMemo(() => {
    const q = projectQuery.trim().toLowerCase();
    return projects.filter((p) => {
      if (projectFilter === "pinned" && !p.pinned) return false;
      if (projectFilter === "folders" && !p.folder) return false;
      if (projectFilter === "plane" && !p.planeId) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        (p.folder?.toLowerCase().includes(q) ?? false) ||
        (p.planeIdentifier?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [projects, projectFilter, projectQuery]);

  // Keep active project valid.
  useEffect(() => {
    if (projects.length === 0) {
      setActiveProjectId(null);
      return;
    }
    if (!activeProjectId || !projects.some((p) => p.id === activeProjectId)) {
      setActiveProjectId(projects[0].id);
    }
  }, [projects, activeProjectId]);

  const activeProject: KnowledgeProject | null = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId]
  );

  // Reset scoped search and selection when switching projects.
  useEffect(() => {
    setItemQuery("");
    setSelected(null);
    setDocContent("");
    setDocContentError(null);
  }, [activeProjectId]);

  // Load markdown docs strictly for the active project's folder.
  useEffect(() => {
    let cancelled = false;
    if (!activeProject?.folder) {
      setDocs([]);
      setDocsError(null);
      setDocsLoading(false);
      return;
    }
    setDocsLoading(true);
    setDocsError(null);
    knowledgeListDocs(activeProject.folder)
      .then((list) => {
        if (cancelled) return;
        setDocs(list);
      })
      .catch((err) => {
        if (cancelled) return;
        setDocs([]);
        setDocsError(String(err));
      })
      .finally(() => {
        if (!cancelled) setDocsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeProject?.folder, docsNonce]);

  const projectNotes = useMemo(
    () => (activeProject ? notesForProject(notes, activeProject.id) : []),
    [notes, activeProject]
  );

  const filteredDocs = useMemo(() => filterProjectDocs(docs, itemQuery), [docs, itemQuery]);
  const filteredNotes = useMemo(() => filterProjectNotes(projectNotes, itemQuery), [projectNotes, itemQuery]);

  // Auto-select first doc or note when a project loads.
  useEffect(() => {
    if (!activeProject || selected) return;
    if (docs.length > 0) {
      setSelected({ kind: "doc", relPath: docs[0].rel_path });
    } else if (projectNotes.length > 0) {
      setSelected({ kind: "note", id: projectNotes[0].id });
    }
  }, [activeProject, docs, projectNotes, selected]);

  // Load selected repo doc content.
  useEffect(() => {
    let cancelled = false;
    if (!selected || selected.kind !== "doc" || !activeProject?.folder) {
      return;
    }
    const fullPath = joinProjectPath(activeProject.folder, selected.relPath);
    setDocContentLoading(true);
    setDocContentError(null);
    folderReadFile(fullPath)
      .then((content) => {
        if (!cancelled) setDocContent(content);
      })
      .catch((err) => {
        if (!cancelled) {
          setDocContent("");
          setDocContentError(String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setDocContentLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selected, activeProject?.folder]);

  const activeNote = useMemo(
    () =>
      selected?.kind === "note"
        ? projectNotes.find((n) => n.id === selected.id) ?? null
        : null,
    [selected, projectNotes]
  );

  function flashCopied(label: string) {
    setCopiedMsg(label);
    window.setTimeout(() => setCopiedMsg((cur) => (cur === label ? null : cur)), 1600);
  }

  async function handleCopy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      flashCopied(label);
    } catch {
      // clipboard unavailable
    }
  }

  async function handleAddFolder() {
    const picked = await pickLocalPath("folder");
    if (!picked) return;
    const norm = normalizeFolderPath(picked);
    const id = folderProjectId(norm);
    setPrefs((prev) => ({
      ...prev,
      addedFolders: prev.addedFolders.includes(norm) ? prev.addedFolders : [...prev.addedFolders, norm],
      hiddenIds: prev.hiddenIds.filter((x) => x !== id),
    }));
    setActiveProjectId(id);
    setPane("items");
  }

  async function handleLinkFolder(project: KnowledgeProject) {
    if (!project.planeId) return;
    const picked = await pickLocalPath("folder");
    if (!picked) return;
    const norm = normalizeFolderPath(picked);
    const newId = folderProjectId(norm);
    setPrefs((prev) => ({
      ...prev,
      addedFolders: prev.addedFolders.includes(norm) ? prev.addedFolders : [...prev.addedFolders, norm],
      hiddenIds: prev.hiddenIds.filter((x) => x !== newId && x !== planeProjectId(project.planeId!)),
      planeLinks: { ...prev.planeLinks, [project.planeId!]: norm },
    }));
    // Migrate custom notes attached to the unlinked Plane project id.
    const oldId = planeProjectId(project.planeId);
    setNotes((prev) =>
      prev.map((n) => (n.projectId === oldId ? { ...n, projectId: newId } : n))
    );
    setActiveProjectId(newId);
    setPane("items");
  }

  function handleTogglePin(project: KnowledgeProject) {
    setPrefs((prev) => {
      const pinned = prev.pinnedIds.includes(project.id)
        ? prev.pinnedIds.filter((id) => id !== project.id)
        : [...prev.pinnedIds, project.id];
      return { ...prev, pinnedIds: pinned };
    });
  }

  function handleRemoveProject(project: KnowledgeProject) {
    setPrefs((prev) => ({
      ...prev,
      addedFolders: project.folder ? prev.addedFolders.filter((f) => f !== project.folder) : prev.addedFolders,
      hiddenIds: prev.hiddenIds.includes(project.id) ? prev.hiddenIds : [...prev.hiddenIds, project.id],
      pinnedIds: prev.pinnedIds.filter((id) => id !== project.id),
    }));
  }

  function handleRestoreHidden() {
    setPrefs((prev) => ({ ...prev, hiddenIds: [] }));
  }

  function handleCreateNote() {
    if (!activeProject) return;
    const note: KnowledgeNote = {
      id: makeNoteId(),
      projectId: activeProject.id,
      title: "Untitled note",
      kind: "note",
      body: "",
      updatedAt: new Date().toISOString(),
    };
    setNotes((prev) => [note, ...prev]);
    setSelected({ kind: "note", id: note.id });
    setNoteMode("edit");
    setPane("detail");
  }

  function handleUpdateNote(id: string, patch: Partial<Pick<KnowledgeNote, "title" | "kind" | "body">>) {
    const now = new Date().toISOString();
    setNotes((prev) =>
      prev.map((n) => (n.id === id ? { ...n, ...patch, updatedAt: now } : n))
    );
  }

  function handleDeleteNote(id: string) {
    setNotes((prev) => prev.filter((n) => n.id !== id));
    setSelected(null);
    setPane("items");
  }

  const showNotes = itemFilter === "all" || itemFilter === "notes";
  const showDocs = itemFilter === "all" || itemFilter === "docs";

  return (
    <main className="main-stage kb-stage" aria-label="Knowledge base" data-pane={pane}>
      {/* Column 1: Work projects */}
      <aside className="kb-projects" aria-label="Work projects">
        <div className="kb-pane-head">
          <h2 className="kb-pane-title">Projects</h2>
          <button type="button" className="btn btn--sm" onClick={() => void handleAddFolder()}>
            <Icon name="plus" size={12} /> Add
          </button>
        </div>

        <div className="kb-search-wrap">
          <input
            type="search"
            className="kb-search"
            placeholder="Filter projects…"
            value={projectQuery}
            onChange={(e) => setProjectQuery(e.target.value)}
            aria-label="Filter projects"
          />
        </div>

        <div className="kb-chips" role="group" aria-label="Project source filter">
          {(
            [
              ["all", "All"],
              ["pinned", "Pinned"],
              ["folders", "Folders"],
              ["plane", "Plane"],
            ] as [ProjectFilter, string][]
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              className="kb-chip"
              aria-pressed={projectFilter === val}
              onClick={() => setProjectFilter(val)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="kb-project-list">
          {visibleProjects.length === 0 ? (
            <div className="kb-empty">
              <p>No matching projects.</p>
              {projects.length === 0 && (
                <button type="button" className="btn btn--sm" onClick={() => void handleAddFolder()}>
                  Add project folder
                </button>
              )}
            </div>
          ) : (
            visibleProjects.map((p) => {
              const count = noteCounts.get(p.id) ?? 0;
              const isActive = p.id === activeProject?.id;
              return (
                <div
                  key={p.id}
                  className={`kb-project-row${isActive ? " is-active" : ""}`}
                >
                  <button
                    type="button"
                    className="kb-project-select"
                    onClick={() => {
                      setActiveProjectId(p.id);
                      setPane("items");
                    }}
                  >
                    <div className="kb-project-name-line">
                      <span className="kb-project-name">{p.name}</span>
                      {p.planeIdentifier && <span className="kb-tag">{p.planeIdentifier}</span>}
                      {p.pinned && <span className="kb-pin-dot" title="Pinned" aria-label="Pinned" />}
                    </div>
                    <div className="kb-project-meta">
                      <span className="kb-project-sub">
                        {p.folder ?? "Plane project (no folder linked)"}
                      </span>
                      {count > 0 && <span className="measured">{count}</span>}
                    </div>
                  </button>
                  <div className="kb-project-actions">
                    <button
                      type="button"
                      className="kb-icon-btn"
                      title={p.pinned ? "Unpin project" : "Pin project"}
                      aria-label={p.pinned ? `Unpin ${p.name}` : `Pin ${p.name}`}
                      onClick={() => handleTogglePin(p)}
                    >
                      {p.pinned ? "★" : "☆"}
                    </button>
                    <button
                      type="button"
                      className="kb-icon-btn"
                      title={p.manual ? "Remove project" : "Hide project"}
                      aria-label={p.manual ? `Remove ${p.name}` : `Hide ${p.name}`}
                      onClick={() => handleRemoveProject(p)}
                    >
                      ×
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {prefs.hiddenIds.length > 0 && (
          <div className="kb-hidden-bar">
            <button type="button" className="kb-link-btn" onClick={handleRestoreHidden}>
              Show {prefs.hiddenIds.length} hidden
            </button>
          </div>
        )}
      </aside>

      {/* Column 2: Knowledge strictly for the active project */}
      <section className="kb-items" aria-label="Project knowledge list">
        <BackRow className="kb-back" label="Projects" onBack={() => setPane("projects")} />
        {!activeProject ? (
          <div className="kb-empty">
            <p>Select or add a work project to view its knowledge.</p>
          </div>
        ) : (
          <>
            <div className="kb-pane-head">
              <div className="kb-project-heading">
                <h2 className="kb-pane-title">{activeProject.name}</h2>
                <span className="kb-project-path" title={activeProject.folder ?? undefined}>
                  {activeProject.folder ?? `Plane: ${activeProject.planeIdentifier ?? activeProject.name}`}
                </span>
              </div>
              <button
                type="button"
                className="btn btn--sm btn--accent"
                disabled={!notesLoaded}
                onClick={handleCreateNote}
              >
                <Icon name="plus" size={12} /> Note
              </button>
            </div>

            {!activeProject.folder && activeProject.planeId && (
              <div className="kb-banner">
                <span>No local folder linked. Link one to index its markdown docs.</span>
                <button type="button" className="btn btn--sm" onClick={() => void handleLinkFolder(activeProject)}>
                  Link folder
                </button>
              </div>
            )}

            <div className="kb-search-wrap">
              <input
                type="search"
                className="kb-search"
                placeholder={`Search in ${activeProject.name}…`}
                value={itemQuery}
                onChange={(e) => setItemQuery(e.target.value)}
                aria-label={`Search knowledge in ${activeProject.name}`}
              />
            </div>

            <div className="kb-chips" role="group" aria-label="Knowledge type filter">
              {(
                [
                  ["all", `All (${docs.length + projectNotes.length})`],
                  ["notes", `Notes (${projectNotes.length})`],
                  ["docs", `Docs (${docs.length})`],
                ] as [ItemFilter, string][]
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  className="kb-chip"
                  aria-pressed={itemFilter === val}
                  onClick={() => setItemFilter(val)}
                >
                  {label}
                </button>
              ))}
              {activeProject.folder && (
                <button
                  type="button"
                  className="kb-icon-btn kb-refresh-inline"
                  title="Rescan project docs"
                  aria-label="Rescan project docs"
                  onClick={() => setDocsNonce((n) => n + 1)}
                >
                  <Icon name="refresh" size={12} />
                </button>
              )}
            </div>

            <div className="kb-item-list">
              {showNotes && (
                <div className="kb-group">
                  <div className="kb-group-label">Notes</div>
                  {filteredNotes.length === 0 ? (
                    <div className="kb-empty-inline">
                      {itemQuery ? "No matching notes." : "No custom notes for this project yet."}
                    </div>
                  ) : (
                    filteredNotes.map((n) => {
                      const isActive = selected?.kind === "note" && selected.id === n.id;
                      return (
                        <button
                          key={n.id}
                          type="button"
                          className={`kb-item-row${isActive ? " is-active" : ""}`}
                          onClick={() => {
                            setSelected({ kind: "note", id: n.id });
                            setPane("detail");
                          }}
                        >
                          <div className="kb-item-title-line">
                            <span className="kb-item-title">{n.title || "Untitled note"}</span>
                            <span className="kb-kind-pill">{n.kind}</span>
                          </div>
                          <div className="kb-item-sub">
                            <span>{formatUpdated(n.updatedAt)}</span>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              )}

              {showDocs && activeProject.folder && (
                <div className="kb-group">
                  <div className="kb-group-label">Repo docs</div>
                  {docsLoading ? (
                    <div className="kb-empty-inline">Scanning markdown docs…</div>
                  ) : docsError ? (
                    <div className="kb-empty-inline kb-err">{docsError}</div>
                  ) : filteredDocs.length === 0 ? (
                    <div className="kb-empty-inline">
                      {itemQuery ? "No matching docs." : "No .md / .mdx files found in this folder."}
                    </div>
                  ) : (
                    filteredDocs.map((d) => {
                      const isActive = selected?.kind === "doc" && selected.relPath === d.rel_path;
                      return (
                        <button
                          key={d.rel_path}
                          type="button"
                          className={`kb-item-row${isActive ? " is-active" : ""}`}
                          onClick={() => {
                            setSelected({ kind: "doc", relPath: d.rel_path });
                            setPane("detail");
                          }}
                        >
                          <div className="kb-item-title-line">
                            <span className="kb-item-title">{d.name}</span>
                            <span className="measured">{formatDocSize(d.size)}</span>
                          </div>
                          <div className="kb-item-sub">
                            <span>{d.rel_path}</span>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </section>

      {/* Column 3: Document preview or Note editor */}
      <section className="kb-detail" aria-label="Knowledge viewer">
        <BackRow
          className="kb-back"
          label={activeProject?.name ?? "Projects"}
          onBack={() => setPane(activeProject ? "items" : "projects")}
        />
        {!activeProject || !selected ? (
          <div className="kb-empty kb-empty--center">
            <p>
              {activeProject
                ? `Pick a doc or create a note for ${activeProject.name}.`
                : "Choose a work project on the left to inspect its knowledge base."}
            </p>
            {activeProject && (
              <button type="button" className="btn btn--sm btn--accent" onClick={handleCreateNote}>
                <Icon name="plus" size={12} /> New note in {activeProject.name}
              </button>
            )}
          </div>
        ) : selected.kind === "doc" && activeProject.folder ? (
          <>
            <header className="kb-detail-head">
              <div className="kb-detail-title-wrap">
                <span className="kb-tag">Doc · read-only</span>
                <span className="kb-detail-path">{selected.relPath}</span>
              </div>
              <div className="kb-detail-actions">
                <button
                  type="button"
                  className="btn btn--sm"
                  aria-pressed={docMode === "preview"}
                  onClick={() => setDocMode(docMode === "preview" ? "raw" : "preview")}
                >
                  {docMode === "preview" ? "Raw" : "Preview"}
                </button>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() =>
                    void handleCopy(joinProjectPath(activeProject.folder!, selected.relPath), "Path copied")
                  }
                >
                  {copiedMsg === "Path copied" ? "Copied" : "Copy path"}
                </button>
                <MoreActions>
                  {onOpenInSpaces && (
                    <button
                      type="button"
                      className="btn btn--sm"
                      onClick={() => onOpenInSpaces(activeProject.folder!)}
                    >
                      Open in Spaces
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn--sm"
                    onClick={() => void openAgentFolder(activeProject.folder!)}
                  >
                    Open folder
                  </button>
                </MoreActions>
              </div>
            </header>
            <div className="kb-detail-body">
              {docContentLoading ? (
                <p className="kb-empty-inline">Loading document…</p>
              ) : docContentError ? (
                <p className="kb-empty-inline kb-err">{docContentError}</p>
              ) : docMode === "raw" ? (
                <pre className="kb-raw">{docContent}</pre>
              ) : (
                <MarkdownPreview source={docContent} />
              )}
            </div>
          </>
        ) : activeNote ? (
          <>
            <header className="kb-detail-head">
              <div className="kb-note-meta-controls">
                <input
                  type="text"
                  className="kb-note-title-input"
                  value={activeNote.title}
                  onChange={(e) => handleUpdateNote(activeNote.id, { title: e.target.value })}
                  placeholder="Note title"
                  aria-label="Note title"
                />
                <select
                  className="kb-kind-select"
                  value={activeNote.kind}
                  onChange={(e) =>
                    handleUpdateNote(activeNote.id, { kind: e.target.value as KnowledgeNoteKind })
                  }
                  aria-label="Note kind"
                >
                  {NOTE_KINDS.map((k) => (
                    <option key={k.value} value={k.value}>
                      {k.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="kb-detail-actions">
                <button
                  type="button"
                  className="btn btn--sm"
                  aria-pressed={noteMode === "preview"}
                  onClick={() => setNoteMode(noteMode === "edit" ? "preview" : "edit")}
                >
                  {noteMode === "edit" ? "Preview" : "Edit"}
                </button>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => void handleCopy(activeNote.body, "Note copied")}
                >
                  {copiedMsg === "Note copied" ? "Copied" : "Copy"}
                </button>
                <MoreActions>
                  <button
                    type="button"
                    className="btn btn--sm btn--danger"
                    onClick={() => handleDeleteNote(activeNote.id)}
                  >
                    Delete note
                  </button>
                </MoreActions>
              </div>
            </header>
            <div className="kb-detail-body kb-detail-body--editor">
              {noteMode === "edit" ? (
                <textarea
                  className="kb-note-editor"
                  value={activeNote.body}
                  onChange={(e) => handleUpdateNote(activeNote.id, { body: e.target.value })}
                  placeholder={`Write markdown notes for ${activeProject.name}… (auto-saved)`}
                  aria-label="Note markdown body"
                />
              ) : (
                <MarkdownPreview source={activeNote.body} />
              )}
            </div>
          </>
        ) : null}
      </section>
    </main>
  );
}
