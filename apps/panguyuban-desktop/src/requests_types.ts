export interface KeyValueRow {
  key: string;
  value: string;
  enabled: boolean;
  description?: string;
}

export interface FormDataRow {
  key: string;
  value: string;
  kind: "text" | "file";
  enabled: boolean;
  description?: string;
}

export type AuthConfig =
  | { type: "inherit" }
  | { type: "none" }
  | { type: "bearer"; token: string }
  | { type: "basic"; username: string; password: string }
  | { type: "apikey"; key: string; value: string; addTo: "header" | "query" };

export type BodyConfig =
  | { mode: "none" }
  | { mode: "raw"; language: "json" | "xml" | "text"; raw: string }
  | { mode: "urlencoded"; rows: KeyValueRow[] }
  | { mode: "formdata"; rows: FormDataRow[] }
  | { mode: "graphql"; query: string; variables: string };

export interface PreservedScripts {
  prerequest?: string[];
  test?: string[];
}

export interface SavedExample {
  id: string;
  name: string;
  originalRequest?: {
    method: string;
    url: string;
    headers: KeyValueRow[];
    body?: string;
  };
  status: number;
  statusText: string;
  headers: KeyValueRow[];
  body: string;
}

export interface RequestFile {
  schemaVersion: 1;
  id: string;
  name: string;
  description?: string;
  method: string;
  url: string;
  params: KeyValueRow[];
  pathParams?: KeyValueRow[];
  headers: KeyValueRow[];
  auth: AuthConfig;
  body: BodyConfig;
  examples: SavedExample[];
  scripts?: PreservedScripts;
}

export interface FolderMeta {
  schemaVersion: 1;
  id: string;
  name: string;
  description?: string;
  auth: AuthConfig;
  order: string[];
  scripts?: PreservedScripts;
}

export interface CollectionMeta {
  schemaVersion: 1;
  id: string;
  name: string;
  description?: string;
  auth: AuthConfig;
  variables: KeyValueRow[];
  order: string[];
  scripts?: PreservedScripts;
}

export interface RequestSummary {
  id: string;
  name: string;
  method: string;
  url: string;
  relPath: string;
  folderPath: string;
  exampleCount: number;
}

export interface FolderNode {
  id: string;
  name: string;
  relPath: string;
  description?: string | null;
  auth: AuthConfig;
  order: string[];
  scripts?: PreservedScripts | null;
  folders: FolderNode[];
  requests: RequestSummary[];
}

export interface CollectionNode {
  id: string;
  name: string;
  relPath: string;
  description?: string | null;
  auth: AuthConfig;
  variables: KeyValueRow[];
  order: string[];
  scripts?: PreservedScripts | null;
  folders: FolderNode[];
  requests: RequestSummary[];
}

export interface WorkspaceTree {
  root: string;
  collections: CollectionNode[];
}

export interface ReadItemResult {
  item: RequestFile;
  hash: string;
}

export interface ImportedRequestPayload {
  slug: string;
  item: RequestFile;
}

export interface ImportedFolderPayload {
  slug: string;
  meta: FolderMeta;
  folders: ImportedFolderPayload[];
  requests: ImportedRequestPayload[];
}

export interface ImportedCollectionPayload {
  meta: CollectionMeta;
  folders: ImportedFolderPayload[];
  requests: ImportedRequestPayload[];
}

export type EnvColor = "none" | "green" | "blue" | "amber" | "red";

export interface EnvVariable {
  key: string;
  value: string;
  enabled: boolean;
  secret: boolean;
}

export interface EnvironmentConfig {
  id: string;
  name: string;
  color: EnvColor;
  isProtected: boolean;
  variables: EnvVariable[];
}

export interface EnvironmentsDoc {
  schemaVersion: 1;
  activeId: string | null;
  globals: EnvVariable[];
  environments: EnvironmentConfig[];
}

export interface EnvironmentStore {
  providerName(): string;
  load(): Promise<EnvironmentsDoc>;
  save(doc: EnvironmentsDoc): Promise<void>;
}

export interface OpenTabRef {
  kind: "saved" | "scratch";
  id: string;
  relPath?: string;
}

export interface RequestsMeta {
  workspaceDir: string;
  activeEnvironmentId: string | null;
  openTabRefs: OpenTabRef[];
  activeTabId: string | null;
  sidebarCollapsed: boolean;
  collapsedIds: string[];
  splitLayout: "vertical" | "horizontal";
  sidebarWidth?: number;
  splitRatioV?: number;
  splitRatioH?: number;
  examplesListWidth?: number;
}

export type MultipartPart =
  | { kind: "text"; name: string; value: string }
  | { kind: "file"; name: string; path: string };

export type BodyPayload =
  | { mode: "none" }
  | { mode: "raw"; text: string }
  | { mode: "urlencoded"; fields: [string, string][] }
  | { mode: "multipart"; parts: MultipartPart[] };
