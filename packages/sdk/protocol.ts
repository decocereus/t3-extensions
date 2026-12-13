export const PROTOCOL = 2;

export const limits = {
  handshakeMs: 10_000,
  concurrentCalls: 32,
  requestBytes: 250_000,
  briefImageBytes: 8 * 1024 * 1024,
  briefTextBytes: 16 * 1024,
  noticeLength: 500,
  storageKeyLength: 128,
  storageValueBytes: 16 * 1024,
  storageTotalBytes: 256 * 1024,
} as const;

export interface Theme {
  mode: "light" | "dark";
  /** T3 CSS custom properties, such as `--background`. */
  variables: Record<string, string>;
}

export interface Ready {
  type: "ready";
  protocol: typeof PROTOCOL;
  nonce: string;
}

export interface Init {
  type: "init";
  protocol: typeof PROTOCOL;
  extensionId: string;
  viewId: string;
  /** The host session ID. Use it to scope server state to this mounted view. */
  viewInstanceId: string;
  project: { id: string; name: string };
  /** Canonical IDs of the enabled extensions. */
  available: string[];
  resourceBase: string;
  storage: Record<string, string>;
  theme: Theme;
  /** Whether the host is currently showing this view. Older hosts omit this. */
  visible?: boolean;
}

export type NoticeLevel = "info" | "success" | "error";

/** Parameters and results for every method a view can call on the host. */
export interface Methods {
  rpc: { params: { method: "GET" | "POST"; route: string; data?: object }; result: unknown };
  "composer.brief": {
    params: { text: string; name: string; mime: "image/jpeg"; bytes: ArrayBuffer };
    result: null;
  };
  "ui.notify": { params: { level: NoticeLevel; message: string }; result: null };
  "ui.openView": { params: { viewId: string }; result: null };
  "ui.close": { params: Record<string, never>; result: null };
  "commands.execute": { params: { command: string; args?: object }; result: unknown };
  "storage.get": { params: { key: string }; result: string | null };
  "storage.set": { params: { key: string; value: string | null }; result: null };
  "resource.url": { params: { route: string }; result: string };
  "resource.uploadUrl": {
    params: { route: string; size: number; contentType: string };
    result: { url: string; expiresAt: number };
  };
  "clipboard.write": { params: { text: string }; result: null };
}
export type Method = keyof Methods;

export interface Call<M extends Method = Method> {
  jsonrpc: "2.0";
  id: number;
  method: M;
  params: Methods[M]["params"];
}

export type Reply =
  | { jsonrpc: "2.0"; id: number; result: unknown }
  | {
      jsonrpc: "2.0";
      id: number;
      error: { code: number; message: string; data?: { code: string } };
    };

export type HostMessage =
  | Init
  | { type: "theme"; theme: Theme }
  | { type: "visibility"; visible: boolean }
  | { type: "event"; name: string; data: unknown }
  | { type: "dispose"; reason: string }
  | Reply;
