export type Project = {
  id: string;
  name: string;
  path: string;
};

export type ContributedView = {
  id: string;
  title: string;
  order?: number;
};

export type ContributedCommand = {
  id: string;
  title: string;
  view?: string;
};

type ContributedMcp = {
  id: string;
  title: string;
  tools: string;
};

type ExtensionContributes = {
  views?: ContributedView[];
  commands?: ContributedCommand[];
  mcp?: ContributedMcp;
};

export type Trust = "web" | "native";

/** What the user reviews before a version can run. Approval binds to `digest`. */
export type Release = {
  name: string;
  version: string;
  digest: string;
  provenance: "builtin" | "signed" | "unsigned";
  trust: Trust;
  permissions: string[];
  contributes: ExtensionContributes;
};

export type ExtensionSummary = Release & {
  id: string;
  aliases: string[];
  source: "builtin" | "installed";
  enabled: boolean;
  status: "disabled" | "idle" | "active" | "draining" | "failed";
  nativeApproved: boolean;
  mcpApproved: boolean;
  pendingJobs: number;
  error?: string;
  /** An installed version waiting for review while the one above stays in use. */
  candidate?: Release;
};

export type ExtensionsResponse = {
  revision: number;
  extensions: ExtensionSummary[];
};

export type Library = ExtensionsResponse & {
  libraryId: string;
  projects: Project[];
};

export type CatalogEntry = {
  id: string;
  name: string;
  version: string;
  trust: Trust;
  /** False when this version needs a newer companion. Older companions leave it out. */
  supported?: boolean;
};

/** A signed Tools release for one T3 version. `manual` ones need a new package. */
export type ToolsRelease = {
  kind: "release" | "frontend" | "manual";
  revision: string;
  /** Seconds since 1970. */
  builtAt: number;
};

/** What the companion's last check of the release feed found. Older companions have none. */
export type UpdateCheck = {
  checking: boolean;
  checkedAt: number | null;
  error: string;
  releases: Record<string, ToolsRelease>;
  extensions: { id: string; name: string; version: string }[];
};

export type UpdateStatus = {
  phase: "idle" | "building" | "applying";
  pin: string;
  ready: string | null;
  build: string | null;
  kind?: "release" | "frontend" | null;
  error: string;
  processing: boolean;
  restarting?: boolean;
  updates?: UpdateCheck;
};

export type SessionDescriptor = {
  sid: string;
  entryUrl: string;
  resourceBase: string;
  nonce: string;
  expiresAt: number;
  storage?: Record<string, string>;
};

export type Theme = {
  mode: "light" | "dark";
  variables: Record<string, string>;
};

export type InitMessage = {
  type: "init";
  protocol: 2;
  extensionId: string;
  viewId: string;
  viewInstanceId: string;
  project: { id: string; name: string };
  available: string[];
  resourceBase: string;
  storage: Record<string, string>;
  theme: Theme;
  visible: boolean;
};

export type RpcCall = {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params: Record<string, unknown>;
};

export type RpcReply =
  | { jsonrpc: "2.0"; id: number; result: unknown }
  | {
      jsonrpc: "2.0";
      id: number;
      error: { code: number; message: string; data?: { code: string } };
    };

export type HostMessage =
  | InitMessage
  | { type: "theme"; theme: Theme }
  | { type: "visibility"; visible: boolean }
  | { type: "event"; name: string; data: unknown }
  | { type: "dispose"; reason: string }
  | RpcReply;

export type ResolvedView = {
  extension: ExtensionSummary;
  view: ContributedView;
};

export type ResolvedCommand = {
  extension: ExtensionSummary;
  command: ContributedCommand;
};

export type NotifyLevel = "info" | "success" | "error";

export type InstallRequest =
  | { source: "package" | "directory"; path: string }
  | { source: "catalog"; id: string; version: string };
