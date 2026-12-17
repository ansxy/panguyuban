import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  appDataGet,
  appDataSet,
  cancelHttp,
  HttpResponse,
  requestsCreateFolder,
  requestsDeletePath,
  requestsImportCollection,
  requestsLoadWorkspace,
  requestsReadItem,
  requestsWriteItem,
  requestsWriteMeta,
  sendHttp,
} from "./api";
import { parsePostmanCollection, parsePostmanEnvironment, slugify } from "./postman";
import {
  createLocalEnvironmentStore,
  defaultEnvironmentsDoc,
  type DiskReloadEntry,
  findRequestContext,
  mergeReloadedTabs,
  prepareOutgoingRequest,
} from "./requests_logic";
import type {
  CollectionMeta,
  EnvironmentConfig,
  EnvironmentsDoc,
  FolderMeta,
  ImportedCollectionPayload,
  OpenTabRef,
  RequestFile,
  RequestsMeta,
  SavedExample,
  WorkspaceTree,
} from "./requests_types";

const DEFAULT_WORKSPACE_DIR = "~/Documents/Panguyuban/Requests";
const LEGACY_STORE_KEY = "panguyuban.requests.v2";
const META_KEY = "requests_meta";
const SCRATCH_KEY = "requests";

export type RequestOutcome =
  | { pending: true; requestId: string }
  | { response: HttpResponse; usedSecretValues: string[]; sentAtMs: number }
  | { error: string };

export interface OpenTab {
  kind: "saved" | "scratch";
  id: string;
  relPath?: string;
  diskHash?: string;
  dirty: boolean;
  externalDrift?: boolean;
  draft: RequestFile;
}

export interface PendingProdConfirm {
  tabId: string;
  method: string;
  url: string;
  envName: string;
}

export interface PendingConflict {
  tabId: string;
  relPath: string;
  message: string;
}

export interface PendingImportCollision {
  slug: string;
  collectionName: string;
  payload: ImportedCollectionPayload;
}

export interface PendingCloseDirty {
  tabId: string;
  name: string;
}

export function blankRequestFile(name = "Untitled"): RequestFile {
  return {
    schemaVersion: 1,
    id: crypto.randomUUID(),
    name,
    method: "GET",
    url: "",
    params: [],
    headers: [],
    auth: { type: "inherit" },
    body: { mode: "none" },
    examples: [],
  };
}

function defaultMeta(): RequestsMeta {
  return {
    workspaceDir: DEFAULT_WORKSPACE_DIR,
    activeEnvironmentId: null,
    openTabRefs: [],
    activeTabId: null,
    sidebarCollapsed: false,
    collapsedIds: [],
    splitLayout: "vertical",
  };
}

/** Migrates legacy flat RequestDraft[] stored under "requests" into scratch RequestFile tabs. */
function parseLegacyScratchTabs(raw: string): OpenTab[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return [];
    const tabs: OpenTab[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.schemaVersion === 1 && entry.body && typeof entry.body === "object") {
        const draft = entry as RequestFile;
        tabs.push({ kind: "scratch", id: draft.id || crypto.randomUUID(), dirty: false, draft });
        continue;
      }
      // Old v2 shape: { id, name?, method, url, params, headers, contentType, body: string }
      const old = entry as {
        id?: string;
        name?: string;
        method?: string;
        url?: string;
        params?: { key: string; value: string; enabled: boolean }[];
        headers?: { key: string; value: string; enabled: boolean }[];
        contentType?: string;
        body?: string;
      };
      const ct = old.contentType ?? "none";
      const bodyText = typeof old.body === "string" ? old.body : "";
      const body: RequestFile["body"] =
        ct === "none"
          ? { mode: "none" }
          : ct === "application/x-www-form-urlencoded"
            ? {
                mode: "urlencoded",
                rows: Array.from(new URLSearchParams(bodyText).entries()).map(([key, value]) => ({
                  key,
                  value,
                  enabled: true,
                })),
              }
            : {
                mode: "raw",
                language: ct.includes("json") ? "json" : ct.includes("xml") ? "xml" : "text",
                raw: bodyText,
              };
      const id = old.id || crypto.randomUUID();
      tabs.push({
        kind: "scratch",
        id,
        dirty: false,
        draft: {
          schemaVersion: 1,
          id,
          name: old.name || "Untitled",
          method: (old.method || "GET").toUpperCase(),
          url: old.url || "",
          params: Array.isArray(old.params) ? old.params : [],
          headers: Array.isArray(old.headers) ? old.headers : [],
          auth: { type: "none" },
          body,
          examples: [],
        },
      });
    }
    return tabs;
  } catch {
    return [];
  }
}

function makeScratchTab(): OpenTab {
  const draft = blankRequestFile("Untitled");
  draft.auth = { type: "none" };
  return { kind: "scratch", id: draft.id, dirty: false, draft };
}

function isMutatingMethod(method: string): boolean {
  const m = method.toUpperCase();
  return m !== "GET" && m !== "HEAD" && m !== "OPTIONS";
}

export function useRequests() {
  const envStore = useMemo(() => createLocalEnvironmentStore(appDataGet, appDataSet), []);

  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [meta, setMeta] = useState<RequestsMeta>(defaultMeta);
  const [workspace, setWorkspace] = useState<WorkspaceTree>({ root: DEFAULT_WORKSPACE_DIR, collections: [] });
  const [envsDoc, setEnvsDoc] = useState<EnvironmentsDoc>(defaultEnvironmentsDoc);
  const [tabs, setTabs] = useState<OpenTab[]>([makeScratchTab()]);
  const [activeTabId, setActiveTabId] = useState<string>("");

  const [outcomes, setOutcomes] = useState<Record<string, RequestOutcome>>({});
  const [previousResponses, setPreviousResponses] = useState<Record<string, HttpResponse>>({});

  const [pendingConfirm, setPendingConfirm] = useState<PendingProdConfirm | null>(null);
  const [pendingConflict, setPendingConflict] = useState<PendingConflict | null>(null);
  const [pendingImportCollision, setPendingImportCollision] = useState<PendingImportCollision | null>(null);
  const [pendingCloseDirty, setPendingCloseDirty] = useState<PendingCloseDirty | null>(null);

  const loadedRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const tabsRef = useRef<OpenTab[]>(tabs);
  tabsRef.current = tabs;

  // Initial load of meta, envs, legacy scratch tabs, and workspace folder
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let nextMeta = defaultMeta();
      const rawMeta = await appDataGet(META_KEY);
      if (rawMeta) {
        try {
          nextMeta = { ...nextMeta, ...(JSON.parse(rawMeta) as Partial<RequestsMeta>) };
        } catch {
          /* start with default meta */
        }
      }

      const loadedEnvs = await envStore.load();
      if (nextMeta.activeEnvironmentId && !loadedEnvs.activeId) {
        loadedEnvs.activeId = nextMeta.activeEnvironmentId;
      }

      let rawScratch = await appDataGet(SCRATCH_KEY);
      if (rawScratch === null) {
        try {
          const legacy = window.localStorage.getItem(LEGACY_STORE_KEY);
          if (legacy) {
            rawScratch = legacy;
            await appDataSet(SCRATCH_KEY, legacy);
            window.localStorage.removeItem(LEGACY_STORE_KEY);
          }
        } catch {
          /* ignore */
        }
      }

      const scratchTabs = rawScratch ? parseLegacyScratchTabs(rawScratch) : [];
      const tree = await requestsLoadWorkspace(nextMeta.workspaceDir);

      // Rehydrate saved open tabs from disk
      const restoredTabs: OpenTab[] = [];
      const scratchById = new Map(scratchTabs.map((t) => [t.id, t]));
      for (const ref of nextMeta.openTabRefs) {
        if (ref.kind === "saved" && ref.relPath) {
          try {
            const read = await requestsReadItem(nextMeta.workspaceDir, ref.relPath);
            restoredTabs.push({
              kind: "saved",
              id: read.item.id || ref.id,
              relPath: ref.relPath,
              diskHash: read.hash,
              dirty: false,
              draft: read.item,
            });
          } catch {
            /* file moved or deleted externally; skip */
          }
        } else if (ref.kind === "scratch") {
          const hit = scratchById.get(ref.id);
          if (hit) {
            restoredTabs.push(hit);
            scratchById.delete(ref.id);
          }
        }
      }
      // Keep any migrated scratch drafts not yet in openTabRefs (only if non-blank or nothing else open)
      for (const leftover of scratchById.values()) {
        if (leftover.draft.url.trim() !== "" || restoredTabs.length === 0) {
          restoredTabs.push(leftover);
        }
      }
      if (restoredTabs.length === 0) {
        restoredTabs.push(makeScratchTab());
      }

      if (cancelled) return;
      setMeta(nextMeta);
      setEnvsDoc(loadedEnvs);
      setWorkspace(tree);
      setTabs(restoredTabs);
      const chosenActive =
        restoredTabs.find((t) => t.id === nextMeta.activeTabId)?.id ?? restoredTabs[0].id;
      setActiveTabId(chosenActive);
      loadedRef.current = true;
      setLoaded(true);
    })().catch((err) => {
      if (!cancelled) setLoadError(String(err));
    });
    return () => {
      cancelled = true;
    };
  }, [envStore]);

  // Persist meta + scratch tabs debounced once loaded
  useEffect(() => {
    if (!loadedRef.current) return;
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      const openTabRefs: OpenTabRef[] = tabs.map((t) =>
        t.kind === "saved" ? { kind: "saved", id: t.id, relPath: t.relPath } : { kind: "scratch", id: t.id }
      );
      const metaToSave: RequestsMeta = {
        ...meta,
        activeEnvironmentId: envsDoc.activeId,
        openTabRefs,
        activeTabId,
      };
      const scratchDrafts = tabs.filter((t) => t.kind === "scratch").map((t) => t.draft);
      appDataSet(META_KEY, JSON.stringify(metaToSave)).catch(console.error);
      appDataSet(SCRATCH_KEY, JSON.stringify(scratchDrafts)).catch(console.error);
    }, 350);
    return () => {
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    };
  }, [meta, tabs, activeTabId, envsDoc.activeId]);

  const currentTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0],
    [tabs, activeTabId]
  );

  const activeEnv = useMemo<EnvironmentConfig | null>(
    () => envsDoc.environments.find((e) => e.id === envsDoc.activeId) ?? null,
    [envsDoc]
  );

  const currentContext = useMemo(() => {
    if (!currentTab?.relPath) return { collection: null, ancestors: [] };
    return findRequestContext(workspace, currentTab.relPath);
  }, [workspace, currentTab?.relPath]);

  const flashNotice = useCallback((msg: string) => {
    setNotice(msg);
    window.setTimeout(() => {
      setNotice((prev) => (prev === msg ? null : prev));
    }, 3500);
  }, []);

  const reloadWorkspace = useCallback(
    async (overrideRoot?: string) => {
      const root = overrideRoot ?? meta.workspaceDir;
      const tree = await requestsLoadWorkspace(root);
      setWorkspace(tree);

      // Read disk state for currently open saved tabs, then merge functionally so concurrent edits/deletes are never clobbered
      const savedPaths = Array.from(
        new Set(
          tabsRef.current
            .filter((t) => t.kind === "saved" && t.relPath)
            .map((t) => t.relPath!)
        )
      );
      const entries = await Promise.all(
        savedPaths.map(async (relPath): Promise<[string, DiskReloadEntry<RequestFile>]> => {
          try {
            const read = await requestsReadItem(root, relPath);
            return [relPath, { ok: true, hash: read.hash, item: read.item }];
          } catch {
            return [relPath, { ok: false }];
          }
        })
      );
      const diskResults = new Map<string, DiskReloadEntry<RequestFile>>(entries);
      setTabs((curr) => mergeReloadedTabs(curr, diskResults));
    },
    [meta.workspaceDir]
  );

  const setWorkspaceDir = useCallback(
    async (dir: string) => {
      const trimmed = dir.trim() || DEFAULT_WORKSPACE_DIR;
      setMeta((m) => ({ ...m, workspaceDir: trimmed }));
      // Close clean saved tabs from the previous workspace so they don't show false externalDrift
      const remaining = tabsRef.current.filter((t) => t.kind !== "saved" || t.dirty);
      const nextTabs = remaining.length > 0 ? remaining : [makeScratchTab()];
      tabsRef.current = nextTabs;
      setTabs(nextTabs);
      if (!nextTabs.some((t) => t.id === activeTabId)) {
        setActiveTabId(nextTabs[0].id);
      }
      await reloadWorkspace(trimmed);
    },
    [activeTabId, reloadWorkspace]
  );

  const toggleSidebar = useCallback(() => {
    setMeta((m) => ({ ...m, sidebarCollapsed: !m.sidebarCollapsed }));
  }, []);

  const toggleSplitLayout = useCallback(() => {
    setMeta((m) => ({ ...m, splitLayout: m.splitLayout === "vertical" ? "horizontal" : "vertical" }));
  }, []);

  const updateLayout = useCallback(
    (patch: Partial<Pick<RequestsMeta, "sidebarWidth" | "splitRatioV" | "splitRatioH" | "examplesListWidth">>) => {
      setMeta((m) => ({ ...m, ...patch }));
    },
    []
  );

  const toggleCollapsedId = useCallback((id: string) => {
    setMeta((m) => {
      const set = new Set(m.collapsedIds);
      if (set.has(id)) set.delete(id);
      else set.add(id);
      return { ...m, collapsedIds: Array.from(set) };
    });
  }, []);

  const expandId = useCallback((id: string) => {
    setMeta((m) => ({ ...m, collapsedIds: m.collapsedIds.filter((c) => c !== id) }));
  }, []);

  const saveEnvsDoc = useCallback(
    async (next: EnvironmentsDoc) => {
      setEnvsDoc(next);
      await envStore.save(next);
    },
    [envStore]
  );

  const setActiveEnv = useCallback(
    async (envId: string | null) => {
      const next = { ...envsDoc, activeId: envId };
      await saveEnvsDoc(next);
    },
    [envsDoc, saveEnvsDoc]
  );

  const upsertEnvVariable = useCallback(
    async (key: string, value: string, secret = false) => {
      const cleanKey = key.trim();
      if (!cleanKey) return;
      if (activeEnv) {
        const nextEnvs = envsDoc.environments.map((env) => {
          if (env.id !== activeEnv.id) return env;
          const idx = env.variables.findIndex((v) => v.key.trim() === cleanKey);
          const nextVars =
            idx >= 0
              ? env.variables.map((v, i) => (i === idx ? { ...v, value, enabled: true } : v))
              : [...env.variables, { key: cleanKey, value, enabled: true, secret }];
          return { ...env, variables: nextVars };
        });
        await saveEnvsDoc({ ...envsDoc, environments: nextEnvs });
        flashNotice(`Set {{${cleanKey}}} in ${activeEnv.name}`);
      } else {
        const idx = envsDoc.globals.findIndex((v) => v.key.trim() === cleanKey);
        const nextGlobals =
          idx >= 0
            ? envsDoc.globals.map((v, i) => (i === idx ? { ...v, value, enabled: true } : v))
            : [...envsDoc.globals, { key: cleanKey, value, enabled: true, secret }];
        await saveEnvsDoc({ ...envsDoc, globals: nextGlobals });
        flashNotice(`Set {{${cleanKey}}} in Globals`);
      }
    },
    [activeEnv, envsDoc, saveEnvsDoc, flashNotice]
  );

  const openSavedRequest = useCallback(
    async (relPath: string) => {
      const existing = tabs.find((t) => t.kind === "saved" && t.relPath === relPath);
      if (existing) {
        setActiveTabId(existing.id);
        return;
      }
      const read = await requestsReadItem(meta.workspaceDir, relPath);
      const tab: OpenTab = {
        kind: "saved",
        id: read.item.id || crypto.randomUUID(),
        relPath,
        diskHash: read.hash,
        dirty: false,
        draft: read.item,
      };
      setTabs((all) => {
        // Replace a single pristine blank scratch tab if that's all that's open
        if (all.length === 1 && all[0].kind === "scratch" && !all[0].draft.url.trim() && !all[0].dirty) {
          return [tab];
        }
        return [...all, tab];
      });
      setActiveTabId(tab.id);
    },
    [meta.workspaceDir, tabs]
  );

  const openScratchTab = useCallback(() => {
    const tab = makeScratchTab();
    setTabs((all) => [...all, tab]);
    setActiveTabId(tab.id);
  }, []);

  const forceCloseTab = useCallback(
    (tabId: string) => {
      setTabs((all) => {
        const idx = all.findIndex((t) => t.id === tabId);
        const rest = all.filter((t) => t.id !== tabId);
        const next = rest.length > 0 ? rest : [makeScratchTab()];
        if (tabId === activeTabId) {
          setActiveTabId(next[Math.max(0, idx - 1)]?.id ?? next[0].id);
        }
        return next;
      });
      setOutcomes((all) => {
        const copy = { ...all };
        delete copy[tabId];
        return copy;
      });
      setPreviousResponses((all) => {
        const copy = { ...all };
        delete copy[tabId];
        return copy;
      });
      setPendingCloseDirty(null);
    },
    [activeTabId]
  );

  const closeTab = useCallback(
    (tabId: string) => {
      const target = tabs.find((t) => t.id === tabId);
      if (target && target.kind === "saved" && target.dirty) {
        setPendingCloseDirty({ tabId, name: target.draft.name || "Untitled" });
        return;
      }
      forceCloseTab(tabId);
    },
    [tabs, forceCloseTab]
  );

  const updateCurrentDraft = useCallback(
    (change: Partial<RequestFile>) => {
      setTabs((all) =>
        all.map((t) =>
          t.id === currentTab.id ? { ...t, dirty: true, draft: { ...t.draft, ...change } } : t
        )
      );
    },
    [currentTab?.id]
  );

  const saveTab = useCallback(
    async (tab: OpenTab, force = false): Promise<boolean> => {
      if (tab.kind !== "saved" || !tab.relPath) return false;
      try {
        const newHash = await requestsWriteItem(
          meta.workspaceDir,
          tab.relPath,
          tab.draft,
          tab.diskHash ?? null,
          force
        );
        setTabs((all) =>
          all.map((t) =>
            t.id === tab.id ? { ...t, diskHash: newHash, dirty: false, externalDrift: false } : t
          )
        );
        setPendingConflict(null);
        const tree = await requestsLoadWorkspace(meta.workspaceDir);
        setWorkspace(tree);
        flashNotice(`Saved ${tab.draft.name}`);
        return true;
      } catch (err) {
        const msg = String(err);
        if (msg.includes("CONFLICT:")) {
          setPendingConflict({ tabId: tab.id, relPath: tab.relPath, message: msg });
          return false;
        }
        flashNotice(`Save failed: ${msg}`);
        return false;
      }
    },
    [meta.workspaceDir, flashNotice]
  );

  const saveCurrentTab = useCallback(
    async (force = false) => {
      if (!currentTab) return false;
      return saveTab(currentTab, force);
    },
    [currentTab, saveTab]
  );

  const saveTabById = useCallback(
    async (tabId: string, force = false) => {
      const target = tabsRef.current.find((t) => t.id === tabId);
      if (!target) return false;
      return saveTab(target, force);
    },
    [saveTab]
  );

  const reloadTabFromDisk = useCallback(
    async (tabId: string) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab?.relPath) return;
      try {
        const read = await requestsReadItem(meta.workspaceDir, tab.relPath);
        setTabs((all) =>
          all.map((t) =>
            t.id === tabId
              ? { ...t, draft: read.item, diskHash: read.hash, dirty: false, externalDrift: false }
              : t
          )
        );
        setPendingConflict(null);
        flashNotice(`Reloaded ${read.item.name} from disk`);
      } catch (err) {
        setPendingConflict(null);
        flashNotice(`Could not reload '${tab.relPath}': ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [meta.workspaceDir, flashNotice]
  );

  const resolveConflict = useCallback(
    async (choice: "overwrite" | "reload" | "cancel") => {
      if (!pendingConflict) return;
      const tab = tabs.find((t) => t.id === pendingConflict.tabId);
      if (choice === "cancel" || !tab) {
        setPendingConflict(null);
        return;
      }
      if (choice === "overwrite") {
        await saveTab(tab, true);
      } else {
        await reloadTabFromDisk(tab.id);
      }
    },
    [pendingConflict, tabs, saveTab, reloadTabFromDisk]
  );

  const promoteScratchToCollection = useCallback(
    async (targetDirRelPath: string, name: string) => {
      if (!currentTab) return;
      const cleanName = name.trim() || "Untitled Request";
      const baseSlug = slugify(cleanName);
      const existingPaths = new Set<string>();
      const collect = (
        folders: WorkspaceTree["collections"][number]["folders"],
        reqs: WorkspaceTree["collections"][number]["requests"]
      ) => {
        reqs.forEach((r) => existingPaths.add(r.relPath));
        folders.forEach((f) => collect(f.folders, f.requests));
      };
      workspace.collections.forEach((c) => collect(c.folders, c.requests));

      let relPath = targetDirRelPath ? `${targetDirRelPath}/${baseSlug}.json` : `${baseSlug}.json`;
      if (existingPaths.has(relPath)) {
        for (let i = 2; i < 1000; i++) {
          const alt = targetDirRelPath
            ? `${targetDirRelPath}/${baseSlug}-${i}.json`
            : `${baseSlug}-${i}.json`;
          if (!existingPaths.has(alt)) {
            relPath = alt;
            break;
          }
        }
      }

      const nextDraft: RequestFile = { ...currentTab.draft, name: cleanName };
      try {
        const hash = await requestsWriteItem(meta.workspaceDir, relPath, nextDraft, null, false);
        setTabs((all) =>
          all.map((t) =>
            t.id === currentTab.id
              ? { kind: "saved", id: nextDraft.id, relPath, diskHash: hash, dirty: false, draft: nextDraft }
              : t
          )
        );
        const tree = await requestsLoadWorkspace(meta.workspaceDir);
        setWorkspace(tree);
        flashNotice(`Saved to ${relPath}`);
      } catch (err) {
        flashNotice(`Save failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [currentTab, workspace, meta.workspaceDir, flashNotice]
  );

  const executeSend = useCallback(
    async (tab: OpenTab) => {
      const ctx = tab.relPath ? findRequestContext(workspace, tab.relPath) : { collection: null, ancestors: [] };
      const prepared = prepareOutgoingRequest(
        tab.draft,
        activeEnv,
        ctx.collection?.variables ?? [],
        envsDoc.globals,
        ctx.ancestors
      );
      if (!prepared.url.trim()) return;

      const requestId = crypto.randomUUID();
      setOutcomes((all) => {
        const prev = all[tab.id];
        if (prev && "response" in prev) {
          setPreviousResponses((p) => ({ ...p, [tab.id]: prev.response }));
        }
        return { ...all, [tab.id]: { pending: true, requestId } };
      });

      let outcome: RequestOutcome;
      try {
        const response = await sendHttp({
          request_id: requestId,
          method: prepared.method,
          url: prepared.url,
          headers: prepared.headers,
          body_payload: prepared.bodyPayload,
        });
        outcome = {
          response,
          usedSecretValues: prepared.usedSecretValues,
          sentAtMs: Date.now(),
        };
      } catch (err) {
        outcome = { error: String(err) };
      }
      setOutcomes((all) => ({ ...all, [tab.id]: outcome }));
    },
    [workspace, activeEnv, envsDoc.globals]
  );

  const sendCurrent = useCallback(async () => {
    if (!currentTab || !currentTab.draft.url.trim()) return;
    if (activeEnv?.isProtected && isMutatingMethod(currentTab.draft.method)) {
      const ctx = currentTab.relPath
        ? findRequestContext(workspace, currentTab.relPath)
        : { collection: null, ancestors: [] };
      const prepared = prepareOutgoingRequest(
        currentTab.draft,
        activeEnv,
        ctx.collection?.variables ?? [],
        envsDoc.globals,
        ctx.ancestors
      );
      setPendingConfirm({
        tabId: currentTab.id,
        method: prepared.method,
        url: prepared.url,
        envName: activeEnv.name,
      });
      return;
    }
    await executeSend(currentTab);
  }, [currentTab, activeEnv, workspace, envsDoc.globals, executeSend]);

  const resolveConfirm = useCallback(
    async (confirmed: boolean) => {
      const pending = pendingConfirm;
      setPendingConfirm(null);
      if (!confirmed || !pending) return;
      const tab = tabs.find((t) => t.id === pending.tabId);
      if (tab) await executeSend(tab);
    },
    [pendingConfirm, tabs, executeSend]
  );

  const cancelCurrent = useCallback(async () => {
    if (!currentTab) return;
    const outcome = outcomes[currentTab.id];
    if (outcome && "pending" in outcome) {
      await cancelHttp(outcome.requestId);
    }
  }, [currentTab, outcomes]);

  // Workspace CRUD
  const createCollection = useCallback(
    async (name: string) => {
      const clean = name.trim() || "New Collection";
      const colMeta: CollectionMeta = {
        schemaVersion: 1,
        id: crypto.randomUUID(),
        name: clean,
        auth: { type: "none" },
        variables: [],
        order: [],
      };
      await requestsCreateFolder(meta.workspaceDir, "", slugify(clean), true, colMeta);
      expandId(colMeta.id);
      await reloadWorkspace();
      flashNotice(`Created collection "${clean}"`);
    },
    [meta.workspaceDir, expandId, reloadWorkspace, flashNotice]
  );

  const createFolder = useCallback(
    async (parentRelPath: string, name: string) => {
      const clean = name.trim() || "New Folder";
      const folderMeta: FolderMeta = {
        schemaVersion: 1,
        id: crypto.randomUUID(),
        name: clean,
        auth: { type: "inherit" },
        order: [],
      };
      await requestsCreateFolder(meta.workspaceDir, parentRelPath, slugify(clean), false, folderMeta);
      await reloadWorkspace();
      flashNotice(`Created folder "${clean}"`);
    },
    [meta.workspaceDir, reloadWorkspace, flashNotice]
  );

  const createRequestInFolder = useCallback(
    async (parentRelPath: string, name: string) => {
      const clean = name.trim() || "New Request";
      const req = blankRequestFile(clean);
      const baseSlug = slugify(clean);
      let candidate = `${parentRelPath}/${baseSlug}.json`;
      // Ensure non-colliding filename if already open/present
      const existingPaths = new Set<string>();
      const collect = (folders: WorkspaceTree["collections"][number]["folders"], reqs: WorkspaceTree["collections"][number]["requests"]) => {
        reqs.forEach((r) => existingPaths.add(r.relPath));
        folders.forEach((f) => collect(f.folders, f.requests));
      };
      workspace.collections.forEach((c) => collect(c.folders, c.requests));
      if (existingPaths.has(candidate)) {
        for (let i = 2; i < 1000; i++) {
          const alt = `${parentRelPath}/${baseSlug}-${i}.json`;
          if (!existingPaths.has(alt)) {
            candidate = alt;
            break;
          }
        }
      }
      await requestsWriteItem(meta.workspaceDir, candidate, req, null, true);
      await reloadWorkspace();
      await openSavedRequest(candidate);
    },
    [meta.workspaceDir, workspace, reloadWorkspace, openSavedRequest]
  );

  const duplicateRequest = useCallback(
    async (relPath: string) => {
      const read = await requestsReadItem(meta.workspaceDir, relPath);
      const copy: RequestFile = {
        ...read.item,
        id: crypto.randomUUID(),
        name: `${read.item.name} Copy`,
      };
      const parent = relPath.includes("/") ? relPath.slice(0, relPath.lastIndexOf("/")) : "";
      const slug = slugify(copy.name);
      const dest = parent ? `${parent}/${slug}-${copy.id.slice(0, 4)}.json` : `${slug}.json`;
      await requestsWriteItem(meta.workspaceDir, dest, copy, null, true);
      await reloadWorkspace();
      await openSavedRequest(dest);
    },
    [meta.workspaceDir, reloadWorkspace, openSavedRequest]
  );

  const deleteNode = useCallback(
    async (relPath: string) => {
      await requestsDeletePath(meta.workspaceDir, relPath);
      const removedIds: string[] = [];
      const kept = tabsRef.current.filter((t) => {
        const hit = Boolean(t.relPath && (t.relPath === relPath || t.relPath.startsWith(`${relPath}/`)));
        if (hit) removedIds.push(t.id);
        return !hit;
      });
      const nextTabs = kept.length > 0 ? kept : [makeScratchTab()];
      tabsRef.current = nextTabs;
      setTabs(nextTabs);
      if (removedIds.includes(activeTabId)) {
        setActiveTabId(nextTabs[0].id);
      }
      if (removedIds.length > 0) {
        setOutcomes((all) => {
          const copy = { ...all };
          removedIds.forEach((id) => delete copy[id]);
          return copy;
        });
        setPreviousResponses((all) => {
          const copy = { ...all };
          removedIds.forEach((id) => delete copy[id]);
          return copy;
        });
      }
      await reloadWorkspace();
      flashNotice(`Deleted ${relPath}`);
    },
    [meta.workspaceDir, activeTabId, reloadWorkspace, flashNotice]
  );

  const updateCollectionMeta = useCallback(
    async (colRelPath: string, nextMeta: CollectionMeta) => {
      await requestsWriteMeta(meta.workspaceDir, `${colRelPath}/_collection.json`, nextMeta);
      await reloadWorkspace();
      flashNotice(`Updated collection "${nextMeta.name}"`);
    },
    [meta.workspaceDir, reloadWorkspace, flashNotice]
  );

  const updateFolderMeta = useCallback(
    async (folderRelPath: string, nextMeta: FolderMeta) => {
      await requestsWriteMeta(meta.workspaceDir, `${folderRelPath}/_folder.json`, nextMeta);
      await reloadWorkspace();
      flashNotice(`Updated folder "${nextMeta.name}"`);
    },
    [meta.workspaceDir, reloadWorkspace, flashNotice]
  );

  // Postman Import
  const importPostmanCollectionText = useCallback(
    async (text: string) => {
      const payload = parsePostmanCollection(text);
      const slug = slugify(payload.meta.name);
      const exists = workspace.collections.some((c) => c.relPath === slug);
      if (exists) {
        setPendingImportCollision({ slug, collectionName: payload.meta.name, payload });
        return;
      }
      await requestsImportCollection(meta.workspaceDir, slug, payload, "copy");
      expandId(payload.meta.id);
      await reloadWorkspace();
      flashNotice(`Imported collection "${payload.meta.name}"`);
    },
    [workspace.collections, meta.workspaceDir, expandId, reloadWorkspace, flashNotice]
  );

  const resolveImportCollision = useCallback(
    async (mode: "copy" | "replace" | "cancel") => {
      const pending = pendingImportCollision;
      setPendingImportCollision(null);
      if (!pending || mode === "cancel") return;
      await requestsImportCollection(meta.workspaceDir, pending.slug, pending.payload, mode);
      expandId(pending.payload.meta.id);
      await reloadWorkspace();
      flashNotice(
        mode === "replace"
          ? `Replaced collection "${pending.collectionName}"`
          : `Imported copy of "${pending.collectionName}"`
      );
    },
    [pendingImportCollision, meta.workspaceDir, expandId, reloadWorkspace, flashNotice]
  );

  const importPostmanEnvironmentText = useCallback(
    async (text: string) => {
      const imported = parsePostmanEnvironment(text);
      const existingIdx = envsDoc.environments.findIndex(
        (e) => e.name.toLowerCase() === imported.name.toLowerCase()
      );
      const nextEnvs =
        existingIdx >= 0
          ? envsDoc.environments.map((e, i) => (i === existingIdx ? { ...imported, id: e.id } : e))
          : [...envsDoc.environments, imported];
      const activeId = existingIdx >= 0 ? envsDoc.environments[existingIdx].id : imported.id;
      await saveEnvsDoc({ ...envsDoc, activeId, environments: nextEnvs });
      flashNotice(
        existingIdx >= 0
          ? `Updated environment "${imported.name}"`
          : `Imported environment "${imported.name}"`
      );
    },
    [envsDoc, saveEnvsDoc, flashNotice]
  );

  // Saved Examples on active request
  const saveExampleOnCurrent = useCallback(
    async (example: SavedExample) => {
      if (!currentTab) return;
      const nextDraft: RequestFile = {
        ...currentTab.draft,
        examples: [...currentTab.draft.examples, example],
      };
      const updatedTab: OpenTab = { ...currentTab, dirty: true, draft: nextDraft };
      setTabs((all) => all.map((t) => (t.id === currentTab.id ? updatedTab : t)));
      if (updatedTab.kind === "saved" && updatedTab.relPath) {
        await saveTab(updatedTab, false);
      } else {
        flashNotice(`Added example "${example.name}" (save tab to collection to persist to git)`);
      }
    },
    [currentTab, saveTab, flashNotice]
  );

  const deleteExampleOnCurrent = useCallback(
    async (exampleId: string) => {
      if (!currentTab) return;
      const nextDraft: RequestFile = {
        ...currentTab.draft,
        examples: currentTab.draft.examples.filter((e) => e.id !== exampleId),
      };
      const updatedTab: OpenTab = { ...currentTab, dirty: true, draft: nextDraft };
      setTabs((all) => all.map((t) => (t.id === currentTab.id ? updatedTab : t)));
      if (updatedTab.kind === "saved" && updatedTab.relPath) {
        await saveTab(updatedTab, false);
      }
    },
    [currentTab, saveTab]
  );

  return {
    loaded,
    loadError,
    notice,
    meta,
    workspace,
    workspaceDir: meta.workspaceDir,
    setWorkspaceDir,
    reloadWorkspace,
    toggleSidebar,
    toggleSplitLayout,
    updateLayout,
    toggleCollapsedId,
    envProviderName: envStore.providerName(),
    envsDoc,
    activeEnv,
    setActiveEnv,
    saveEnvsDoc,
    upsertEnvVariable,
    tabs,
    drafts: tabs,
    currentTab,
    currentContext,
    currentOutcome: currentTab ? outcomes[currentTab.id] : undefined,
    previousResponse: currentTab ? previousResponses[currentTab.id] : undefined,
    selectTab: setActiveTabId,
    openSavedRequest,
    openScratchTab,
    closeTab,
    forceCloseTab,
    updateCurrentDraft,
    saveCurrentTab,
    saveTabById,
    reloadTabFromDisk,
    promoteScratchToCollection,
    sendCurrent,
    cancelCurrent,
    createCollection,
    createFolder,
    createRequestInFolder,
    duplicateRequest,
    deleteNode,
    updateCollectionMeta,
    updateFolderMeta,
    importPostmanCollectionText,
    importPostmanEnvironmentText,
    saveExampleOnCurrent,
    deleteExampleOnCurrent,
    pendingConfirm,
    resolveConfirm,
    pendingConflict,
    resolveConflict,
    pendingImportCollision,
    resolveImportCollision,
    pendingCloseDirty,
    setPendingCloseDirty,
  };
}

export type RequestsState = ReturnType<typeof useRequests>;
