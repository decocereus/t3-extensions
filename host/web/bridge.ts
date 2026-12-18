import type {
  ExtensionSummary,
  HostMessage,
  InitMessage,
  NotifyLevel,
  Project,
  RpcCall,
  SessionDescriptor,
  Theme,
} from "./types";

const READY_TIMEOUT_MS = 10_000;
const MAX_CONCURRENT_CALLS = 32;
const MAX_REQUEST_BYTES = 250_000;
export const MAX_REPLY_BYTES = 12 * 1024 * 1024;
const MAX_BRIEF_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_BRIEF_TEXT_BYTES = 16 * 1024;
const MAX_STORAGE_VALUE_BYTES = 16 * 1024;
const MAX_UPLOAD_BYTES = 536_870_912;

const CONTROL_CHAR = /[\x00-\x1f\x7f]/;
const MASTER_URL = /^http:\/\/127\.0\.0\.1:\d+\/([a-f0-9]{64})\//;
const SCOPED_URL = /^http:\/\/127\.0\.0\.1:\d+\/s\/[A-Za-z0-9_-]+\//;

type Params = Record<string, unknown>;

/** An error the view receives. `code` is stable and `rpcCode` is its JSON-RPC number. */
export const bridgeError = (code: string, message: string, rpcCode = -32000) =>
  Object.assign(new Error(message), { code, rpcCode });
const invalid = (message: string) => bridgeError("INVALID_PARAMS", message, -32602);
const denied = (message: string) => bridgeError("PERMISSION_DENIED", message);

const errorCode = (error: unknown) =>
  error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "";

/** The companion closed the session. Other 404 replies come from the extension itself. */
export const isSessionGone = (error: unknown) =>
  ["SESSION_NOT_FOUND", "SESSION_EXPIRED"].includes(errorCode(error));

const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).byteLength;
// Fast-path avoids allocating a Uint8Array when UTF-16 length alone proves the string fits or overflows.
const exceedsBytes = (text: string, limit: number) =>
  text.length > limit || (text.length * 3 > limit && byteLength(text) > limit);

const isObject = (value: unknown): value is Params =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function assertScopedUrl(url: unknown, secret: string): asserts url is string {
  if (typeof url !== "string" || !SCOPED_URL.test(url) || (secret && url.includes(secret)))
    throw bridgeError("INVALID_SCOPED_URL", "Invalid scoped session URL.");
}

/** Reads trimmed, printable text. */
function readText(params: Params, name: string, limit: number): string {
  const value = params[name];
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > limit || CONTROL_CHAR.test(text))
    throw invalid(`${name} must be 1 to ${limit} printable characters.`);
  return text;
}

function readRoute({ route }: Params): string {
  const safe = (segment: string) => {
    try {
      const decoded = decodeURIComponent(segment);
      return !["", ".", ".."].includes(decoded) && !/[\\/\x00-\x1f\x7f]/.test(decoded);
    } catch {
      return false;
    }
  };
  if (typeof route !== "string" || route.length > 2048 || !route.split("/").every(safe))
    throw invalid("Invalid relative route.");
  return route;
}

function readObject(params: Params, name: string): Params {
  const value = params[name];
  if (value === undefined) return {};
  if (!isObject(value)) throw invalid(`${name} must be an object.`);
  return { [name]: value };
}

function readStorageKey({ key }: Params): string {
  if (typeof key !== "string" || !key || key.length > 128 || CONTROL_CHAR.test(key))
    throw invalid("Storage keys must be 1 to 128 printable characters.");
  return key;
}

function readCall(data: unknown): RpcCall | null {
  if (!isObject(data)) return null;
  const { jsonrpc, id, method, params } = data;
  return jsonrpc === "2.0" &&
    typeof id === "number" &&
    Number.isSafeInteger(id) &&
    typeof method === "string" &&
    isObject(params)
    ? { jsonrpc, id, method, params }
    : null;
}

export type HandshakeEvent = {
  source: unknown;
  origin: string;
  data: unknown;
  ports: readonly MessagePort[];
};

export type BridgeOptions = {
  protocol: number;
  baseUrl: string;
  extension: ExtensionSummary;
  viewId: string;
  project: Pick<Project, "id" | "name">;
  session: SessionDescriptor;
  getExpectedSource: () => unknown;
  getAvailable: () => string[];
  getTheme: () => Theme;
  getVisible?: () => boolean;
  sessionRpc: (method: string, params: Params) => Promise<unknown>;
  /** Returns the view an enabled command opens, if it declares one. */
  getCommandView?: (command: string) => string | undefined;
  onBrief: (text: string, frame: File) => void;
  onNotify: (level: NotifyLevel, message: string) => void;
  onOpenView: (viewId: string) => boolean;
  onClose: () => void;
  onClipboardWrite: (text: string) => Promise<void>;
  onReady?: () => void;
  onTimeout?: () => void;
  onSessionGone?: () => void;
  readyTimeoutMs?: number;
};

export type Bridge = ReturnType<typeof createBridgeController>;

/** Connects one mounted view to the host. It never passes on the companion's control URL. */
export function createBridgeController(options: BridgeOptions) {
  const { extension, session, sessionRpc } = options;
  const secret = MASTER_URL.exec(options.baseUrl)?.[1] ?? "";
  assertScopedUrl(session.entryUrl, secret);
  assertScopedUrl(session.resourceBase, secret);

  let port: MessagePort | undefined;
  let closed = false;
  let inFlight = 0;
  let pendingVisible: boolean | undefined;
  let lastSentVisible: boolean | undefined;
  const timer = setTimeout(() => {
    closed = true;
    options.onTimeout?.();
  }, options.readyTimeoutMs ?? READY_TIMEOUT_MS);

  function post(payload: HostMessage) {
    if (!closed) port?.postMessage(payload);
  }
  function replyError(id: number, error: unknown) {
    const rpcCode = error instanceof Error && "rpcCode" in error ? Number(error.rpcCode) : -32000;
    const text = (error instanceof Error && error.message) || "Request failed.";
    post({
      jsonrpc: "2.0",
      id,
      error: {
        code: rpcCode,
        message: secret ? text.replaceAll(secret, "[redacted]") : text,
        data: { code: errorCode(error) || "HOST_ERROR" },
      },
    });
  }
  function replyResult(id: number, result: unknown) {
    const json = JSON.stringify(result ?? null);
    if (secret && json.includes(secret))
      throw bridgeError("SECRET_EXPOSURE", "The host blocked this response.");
    if (exceedsBytes(json, MAX_REPLY_BYTES))
      throw bridgeError("RESPONSE_TOO_LARGE", "The response exceeds 12 MiB.");
    post({ jsonrpc: "2.0", id, result: result ?? null });
  }

  function allow(permission: string) {
    if (!extension.permissions.includes(permission))
      throw denied(`${extension.name} does not have the ${permission} permission.`);
  }
  function openView(viewId: string) {
    if (!options.onOpenView(viewId))
      throw bridgeError("VIEW_NOT_FOUND", `The view ${viewId} is not available.`);
  }

  const methods: Record<string, (params: Params) => unknown> = {
    rpc(params) {
      const { method } = params;
      if (extension.trust !== "native") throw denied("Web extensions have no native worker.");
      if (method !== "GET" && method !== "POST") throw invalid("Use GET or POST.");
      allow(method === "GET" ? "project.read" : "project.write");
      const route = readRoute(params);
      if (decodeURIComponent(route.split("/")[0]!).toLowerCase() === "agent")
        throw denied("Views cannot call agent tools.");
      return sessionRpc("rpc", { method, route, ...readObject(params, "data") });
    },
    "composer.brief"(params) {
      allow("composer.brief");
      const { text, mime, bytes } = params;
      if (typeof text !== "string" || exceedsBytes(text, MAX_BRIEF_TEXT_BYTES))
        throw invalid("Draft text must be under 16 KiB.");
      const name = readText(params, "name", 128);
      if (/[\\/]/.test(name) || name === "." || name === "..") throw invalid("Invalid file name.");
      if (
        mime !== "image/jpeg" ||
        !(bytes instanceof ArrayBuffer) ||
        !bytes.byteLength ||
        bytes.byteLength > MAX_BRIEF_IMAGE_BYTES
      )
        throw invalid("Attach a JPEG up to 8 MiB.");
      options.onBrief(text, new File([bytes], name, { type: mime }));
    },
    "ui.notify"(params) {
      allow("ui.notify");
      const { level, message } = params;
      if (level !== "info" && level !== "success" && level !== "error")
        throw invalid("level must be info, success or error.");
      if (typeof message !== "string" || !message.trim() || message.length > 500)
        throw invalid("message must be 1 to 500 characters.");
      options.onNotify(level, message.trim());
    },
    "ui.openView"(params) {
      allow("ui.openView");
      openView(readText(params, "viewId", 128));
    },
    "ui.close"() {
      options.onClose();
    },
    "commands.execute"(params) {
      const command = readText(params, "command", 128);
      if (!extension.contributes.commands?.some((item) => item.id === command))
        allow("commands.execute:" + command);
      const args = readObject(params, "args");
      const view = options.getCommandView?.(command);
      if (!view) return sessionRpc("commands.execute", { command, ...args });
      openView(view);
      return { view };
    },
    "storage.get"(params) {
      allow("storage");
      return sessionRpc("storage.get", { key: readStorageKey(params) });
    },
    async "storage.set"(params) {
      allow("storage");
      const key = readStorageKey(params);
      const { value } = params;
      if (
        value !== null &&
        (typeof value !== "string" || exceedsBytes(value, MAX_STORAGE_VALUE_BYTES))
      )
        throw invalid("Storage values must be null or text up to 16 KiB.");
      await sessionRpc("storage.set", { key, value });
    },
    async "resource.url"(params) {
      allow("resource.read");
      const url = await sessionRpc("resource.url", { route: readRoute(params) });
      assertScopedUrl(url, secret);
      return url;
    },
    async "resource.uploadUrl"(params) {
      allow("resource.upload");
      const route = readRoute(params);
      const { size } = params;
      if (
        typeof size !== "number" ||
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        size > MAX_UPLOAD_BYTES
      )
        throw invalid("Uploads must be between 1 byte and 512 MiB.");
      const contentType = readText(params, "contentType", 256);
      const grant = await sessionRpc("resource.uploadUrl", { route, size, contentType });
      assertScopedUrl(isObject(grant) && grant["url"], secret);
      return grant;
    },
    async "clipboard.write"({ text }) {
      allow("clipboard.write");
      if (typeof text !== "string") throw invalid("text must be a string.");
      await options.onClipboardWrite(text);
    },
  };

  async function dispatch({ method, params }: RpcCall) {
    if (!Object.hasOwn(methods, method))
      throw bridgeError("METHOD_NOT_FOUND", `Unknown SDK method "${method}".`, -32601);
    // A brief carries its image as binary, with its own limit.
    if (method !== "composer.brief" && exceedsBytes(JSON.stringify(params), MAX_REQUEST_BYTES))
      throw bridgeError("REQUEST_TOO_LARGE", "The request exceeds 250 KB.", -32602);
    return methods[method]!(params);
  }

  async function receive({ data }: MessageEvent) {
    const call = readCall(data);
    if (!call) {
      if (isObject(data) && typeof data["id"] === "number")
        replyError(data["id"], bridgeError("INVALID_REQUEST", "Malformed request.", -32600));
      return;
    }
    if (inFlight >= MAX_CONCURRENT_CALLS)
      return replyError(
        call.id,
        bridgeError("TOO_MANY_REQUESTS", `Views can make ${MAX_CONCURRENT_CALLS} calls at once.`),
      );
    inFlight++;
    try {
      replyResult(call.id, await dispatch(call));
    } catch (error) {
      replyError(call.id, error);
      if (!closed && isSessionGone(error)) options.onSessionGone?.();
    } finally {
      inFlight--;
    }
  }

  /** Accepts one `ready` message from the mounted frame and ignores everything else. */
  function handleWindowMessage({ source, origin, data, ports }: HandshakeEvent): boolean {
    const expected = options.getExpectedSource();
    if (!expected || source !== expected) return false;
    const [offered] = ports;
    if (
      closed ||
      port ||
      origin !== "null" ||
      !offered ||
      ports.length !== 1 ||
      !isObject(data) ||
      data["type"] !== "ready" ||
      data["protocol"] !== options.protocol ||
      data["nonce"] !== session.nonce
    ) {
      for (const stray of ports) stray.close();
      return false;
    }
    clearTimeout(timer);
    port = offered;
    port.onmessage = (event) => void receive(event);
    const visible = pendingVisible ?? Boolean(options.getVisible?.() ?? true);
    lastSentVisible = visible;
    const init: InitMessage = {
      type: "init",
      protocol: 2,
      extensionId: extension.id,
      viewId: options.viewId,
      viewInstanceId: session.sid,
      project: { id: options.project.id, name: options.project.name },
      available: options.getAvailable(),
      resourceBase: session.resourceBase,
      storage: session.storage ?? {},
      theme: options.getTheme(),
      visible,
    };
    post(init);
    options.onReady?.();
    return true;
  }

  return {
    handleWindowMessage,
    sendTheme: (theme: Theme) => post({ type: "theme", theme }),
    sendVisibility(visible: boolean) {
      const next = Boolean(visible);
      if (closed) return;
      if (!port) {
        pendingVisible = next;
        return;
      }
      if (lastSentVisible === next) return;
      lastSentVisible = next;
      post({ type: "visibility", visible: next });
    },
    sendEvent(name: string, data: unknown) {
      if (!secret || !JSON.stringify(data ?? null).includes(secret))
        post({ type: "event", name, data });
    },
    dispose(reason: string) {
      clearTimeout(timer);
      post({ type: "dispose", reason });
      closed = true;
      port?.close();
    },
  };
}
