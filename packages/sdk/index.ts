import {
  PROTOCOL,
  limits,
  type Call,
  type HostMessage,
  type Init,
  type Method,
  type Methods,
  type NoticeLevel,
  type Ready,
  type Reply,
  type Theme,
} from "./protocol.ts";

export type * from "./protocol.ts";

/** A failure reported by the host, or by the SDK before a request leaves the view. */
export class ExtensionError extends Error {
  readonly code: string;
  constructor(text: string, code: string) {
    super(text);
    this.name = "ExtensionError";
    this.code = code;
  }
}

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface Extension extends Omit<
  Init,
  "type" | "protocol" | "storage" | "theme" | "visible"
> {
  /** Whether this view is currently visible, combining host layout visibility and document visibility. */
  readonly visible: boolean;
  /** Calls any host method. Prefer the named helpers below. */
  request<M extends Method>(
    method: M,
    params: Methods[M]["params"],
    transfer?: Transferable[],
  ): Promise<Methods[M]["result"]>;
  storage: ViewStorage;
  brief(text: string, image: File): Promise<void>;
  notify(level: NoticeLevel, text: string): Promise<void>;
  openView(viewId: string): Promise<void>;
  execute(command: string, args?: object): Promise<unknown>;
  copy(text: string): Promise<void>;
  upload(route: string, file: Blob): Promise<unknown>;
  close(): Promise<void>;
  onTheme(listener: (theme: Theme) => void): () => void;
  onVisibility(listener: (visible: boolean) => void): () => void;
  onEvent(listener: (name: string, data: unknown) => void): () => void;
  /** Runs once, after the host closes the view. Every later request rejects. */
  onDispose(listener: (reason: string) => void): () => void;
}

/** Synchronous reads and writes over the values the host sent at startup. Writes persist in the background. */
export interface ViewStorage {
  get(key: string): string | null;
  set(key: string, value: string | null): void;
  onError(listener: (error: Error, key: string) => void): () => void;
}

const encoder = new TextEncoder();
const size = (text: string) => encoder.encode(text).byteLength;
const exceedsSize = (text: string, limit: number) =>
  text.length > limit || (text.length * 3 > limit && size(text) > limit);

function listeners<Args extends unknown[]>() {
  const all = new Set<(...args: Args) => void>();
  return {
    count: () => all.size,
    emit(...args: Args) {
      for (const listener of all) listener(...args);
    },
    add(listener: (...args: Args) => void) {
      all.add(listener);
      return () => {
        all.delete(listener);
      };
    },
  };
}

let themed: string[] = [];
function applyTheme({ mode, variables }: Theme) {
  const root = document.documentElement;
  root.classList.toggle("dark", mode === "dark");
  root.style.colorScheme = mode;
  const names = Object.keys(variables).filter((name) => /^--[\w-]+$/.test(name));
  for (const name of themed) if (!names.includes(name)) root.style.removeProperty(name);
  for (const name of names) root.style.setProperty(name, variables[name]!);
  themed = names;
}

type MediaContainer = Pick<ParentNode, "querySelectorAll">;

function documentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

/** Pauses every audio and video element inside `root` (defaults to the current document). */
export function pauseMedia(
  root: MediaContainer | null | undefined = typeof document !== "undefined" ? document : undefined,
): void {
  const media = root?.querySelectorAll?.("audio, video");
  if (!media) return;
  for (const node of media) {
    const element = node as Partial<HTMLMediaElement>;
    if (typeof element.pause === "function") {
      try {
        element.pause();
      } catch {
        // Ignore detached or unready media elements.
      }
    }
  }
}

function takeNonce() {
  const nonce = new URLSearchParams(location.hash.slice(1)).get("nonce");
  if (!nonce || window.parent === window)
    throw new ExtensionError("Open this view from T3 Code.", "NOT_EMBEDDED");
  try {
    history.replaceState(null, "", location.pathname + location.search);
  } catch {
    // Some engines refuse history changes from an opaque origin. The host accepts the nonce once.
  }
  return nonce;
}

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };
type Outgoing = Pending & { method: Method; params: object; transfer: Transferable[] };

function transport(port: MessagePort) {
  const pending = new Map<number, Pending>();
  const waiting: Outgoing[] = [];
  let lastId = 0;
  let closed: ExtensionError | undefined;

  function drain() {
    while (waiting.length && pending.size < limits.concurrentCalls) {
      const { method, params, transfer, ...handlers } = waiting.shift()!;
      const id = ++lastId;
      pending.set(id, handlers);
      try {
        port.postMessage({ jsonrpc: "2.0", id, method, params } as Call, transfer);
      } catch (error) {
        pending.delete(id);
        handlers.reject(new ExtensionError(message(error), "INVALID_MESSAGE"));
      }
    }
  }
  function failPending(error: ExtensionError) {
    const failed = [...pending.values(), ...waiting];
    pending.clear();
    waiting.length = 0;
    for (const { reject } of failed) reject(error);
  }
  return {
    request(method: Method, params: object, transfer: Transferable[]) {
      return new Promise<unknown>((resolve, reject) => {
        if (closed) return reject(closed);
        waiting.push({ method, params, transfer, resolve, reject });
        drain();
      });
    },
    receive(reply: Reply) {
      const call = pending.get(reply.id);
      if (!call) return;
      pending.delete(reply.id);
      if ("error" in reply)
        call.reject(
          new ExtensionError(
            reply.error.message,
            reply.error.data?.code ?? String(reply.error.code),
          ),
        );
      else call.resolve(reply.result);
      drain();
    },
    failPending,
    close(reason: string) {
      closed = new ExtensionError(reason, "VIEW_CLOSED");
      port.close();
      failPending(closed);
    },
  };
}

/** Returns a plain JSON copy, so values the structured clone algorithm rejects never reach the port. */
function plain<T extends object>(params: T): T {
  const json = JSON.stringify(params);
  if (exceedsSize(json, limits.requestBytes))
    throw new ExtensionError("This request is too large.", "REQUEST_TOO_LARGE");
  return JSON.parse(json);
}

function createStorage(
  initial: Record<string, string>,
  persist: (key: string, value: string | null) => Promise<unknown>,
): ViewStorage {
  const values = new Map(Object.entries(initial));
  const dirty = new Set<string>();
  const errors = listeners<[error: Error, key: string]>();
  let total = 0;
  for (const [key, value] of values) total += size(key) + size(value);
  let saving = false;

  // One write at a time, always the newest value. A drag that sets a width 100 times stays cheap.
  async function save() {
    if (saving) return;
    saving = true;
    for (const key of dirty) {
      dirty.delete(key);
      try {
        await persist(key, values.get(key) ?? null);
      } catch (cause) {
        const error = cause instanceof Error ? cause : Error(String(cause));
        if (errors.count()) errors.emit(error, key);
        else console.error("Could not save " + key + ".", error);
      }
    }
    saving = false;
  }
  return {
    get: (key) => values.get(key) ?? null,
    set(key, value) {
      const previous = values.get(key);
      if (value === (previous ?? null)) return;
      const entry = (text: string | null | undefined) =>
        text == null ? 0 : size(key) + size(text);
      const next = total - entry(previous) + entry(value);
      if (
        !key ||
        key.length > limits.storageKeyLength ||
        (value !== null && size(value) > limits.storageValueBytes) ||
        next > limits.storageTotalBytes
      )
        throw new ExtensionError("This value is too large to store.", "STORAGE_LIMIT");
      total = next;
      if (value === null) values.delete(key);
      else values.set(key, value);
      dirty.add(key);
      void save();
    },
    onError: errors.add,
  };
}

function createExtension(
  init: Init,
  channel: ReturnType<typeof transport>,
  events: Pick<Extension, "onTheme" | "onVisibility" | "onEvent" | "onDispose">,
  getVisible: () => boolean,
): Extension {
  const { extensionId, viewId, viewInstanceId, project, available, resourceBase } = init;
  async function request<M extends Method>(
    method: M,
    params: Methods[M]["params"],
    transfer: Transferable[] = [],
  ) {
    const body = transfer.length ? params : plain(params);
    return (await channel.request(method, body, transfer)) as Methods[M]["result"];
  }
  return {
    extensionId,
    viewId,
    viewInstanceId,
    project,
    available,
    resourceBase,
    get visible() {
      return getVisible();
    },
    ...events,
    request,
    storage: createStorage(init.storage, (key, value) => request("storage.set", { key, value })),
    async brief(text, image) {
      if (image.type !== "image/jpeg" || image.size > limits.briefImageBytes)
        throw new ExtensionError("Attach a JPEG up to 8 MiB.", "INVALID_IMAGE");
      if (size(text) > limits.briefTextBytes)
        throw new ExtensionError("Keep the draft text under 16 KiB.", "TEXT_TOO_LARGE");
      const bytes = await image.arrayBuffer();
      await request("composer.brief", { text, name: image.name, mime: "image/jpeg", bytes }, [
        bytes,
      ]);
    },
    async notify(level, text) {
      await request("ui.notify", { level, message: text.slice(0, limits.noticeLength) });
    },
    async openView(view) {
      await request("ui.openView", { viewId: view });
    },
    execute: (command, args) =>
      request("commands.execute", args === undefined ? { command } : { command, args }),
    async copy(text) {
      await request("clipboard.write", { text });
    },
    async upload(route, file) {
      const contentType = file.type || "application/octet-stream";
      const { url } = await request("resource.uploadUrl", { route, size: file.size, contentType });
      const response = await fetch(url, {
        method: "POST",
        body: file,
        headers: { "Content-Type": contentType },
        credentials: "omit",
        redirect: "error",
      });
      const result = await response.json().catch(() => null);
      if (!response.ok)
        throw new ExtensionError(
          result?.error || "The upload failed.",
          result?.code || String(response.status),
        );
      return result;
    },
    async close() {
      await request("ui.close", {});
    },
  };
}

async function open() {
  const nonce = takeNonce();
  const { port1, port2 } = new MessageChannel();
  const channel = transport(port1);
  const themes = listeners<[Theme]>();
  const visibilities = listeners<[visible: boolean]>();
  const events = listeners<[name: string, data: unknown]>();
  const disposals = listeners<[reason: string]>();
  let hostVisible = true;
  let currentVisible = documentVisible();
  let started = false;
  let disposed = false;

  const readVisible = () => hostVisible && documentVisible();
  function syncVisibility() {
    const next = readVisible();
    if (!next) pauseMedia();
    if (next === currentVisible) return;
    currentVisible = next;
    if (started && !disposed) visibilities.emit(next);
  }
  const onDocumentVisibility = () => {
    if (started && !disposed) syncVisibility();
  };
  const onMediaPlay = (event: Event) => {
    if (!started || disposed || readVisible()) return;
    const target = event.target as Partial<HTMLMediaElement> | null;
    if (target && typeof target.pause === "function") {
      try {
        target.pause();
      } catch {
        // Ignore elements that refuse pause.
      }
    }
  };
  function cleanupDom() {
    if (typeof document === "undefined") return;
    document.removeEventListener?.("visibilitychange", onDocumentVisibility);
    document.removeEventListener?.("play", onMediaPlay, true);
  }

  return new Promise<Extension>((resolve, reject) => {
    const timer = setTimeout(
      () => fail("T3 Code did not answer. Close this view and open it again.", "HANDSHAKE_TIMEOUT"),
      limits.handshakeMs,
    );
    function fail(text: string, code: string) {
      disposed = true;
      clearTimeout(timer);
      cleanupDom();
      channel.close(text);
      reject(new ExtensionError(text, code));
    }
    port1.onmessageerror = () =>
      channel.failPending(
        new ExtensionError("T3 Code sent a reply this view cannot read.", "INVALID_REPLY"),
      );
    port1.onmessage = ({ data }: MessageEvent<HostMessage>) => {
      if ("jsonrpc" in data) return channel.receive(data);
      if (data.type === "dispose") {
        disposed = true;
        cleanupDom();
        pauseMedia();
        if (!started) return fail(data.reason, "VIEW_CLOSED");
        channel.close(data.reason);
        return disposals.emit(data.reason);
      }
      if (data.type === "init") {
        if (started) return;
        if (data.protocol !== PROTOCOL)
          return fail("This extension needs a different T3 Code version.", "PROTOCOL_MISMATCH");
        started = true;
        clearTimeout(timer);
        applyTheme(data.theme);
        hostVisible = typeof data.visible === "boolean" ? data.visible : true;
        currentVisible = readVisible();
        if (typeof document !== "undefined") {
          document.addEventListener?.("visibilitychange", onDocumentVisibility);
          document.addEventListener?.("play", onMediaPlay, true);
        }
        if (!currentVisible) pauseMedia();
        return resolve(
          createExtension(
            data,
            channel,
            {
              onTheme: themes.add,
              onVisibility: visibilities.add,
              onEvent: events.add,
              onDispose: disposals.add,
            },
            readVisible,
          ),
        );
      }
      if (!started) return;
      if (data.type === "theme") {
        applyTheme(data.theme);
        themes.emit(data.theme);
      } else if (data.type === "visibility") {
        if (typeof data.visible === "boolean") {
          hostVisible = data.visible;
          syncVisibility();
        }
      } else if (data.type === "event") events.emit(data.name, data.data);
    };
    const ready: Ready = { type: "ready", protocol: PROTOCOL, nonce };
    // The sandboxed view cannot learn the host origin. The host checks the nonce and source window.
    window.parent.postMessage(ready, "*", [port2]);
  });
}

let connection: Promise<Extension> | undefined;
/** Connects this view to T3 Code. Repeated calls return the same connection. */
export function connect(): Promise<Extension> {
  connection ??= open();
  return connection;
}

/**
 * Calls this extension's server. JSON goes over the message port and files go through a one-time
 * upload URL. `url` is the `resourceBase` the host assigned to this view.
 */
export async function call<T>(url: string, route: string, data?: object): Promise<T> {
  const extension = await connect();
  if (url !== extension.resourceBase)
    throw new ExtensionError("This view cannot reach that project.", "WRONG_SCOPE");
  const result =
    data instanceof Blob
      ? extension.upload(route, data)
      : extension.request(
          "rpc",
          data === undefined ? { method: "GET", route } : { method: "POST", route, data },
        );
  return (await result) as T;
}

/** Builds a media URL under `resourceBase` without a host round trip. */
export function resourceUrl(resourceBase: string, route: string) {
  for (const part of route.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      decoded = "";
    }
    if (!decoded || decoded === "." || decoded === ".." || /[/\\?#\x00-\x1f]/.test(decoded))
      throw new ExtensionError("Invalid resource route.", "INVALID_ROUTE");
  }
  return resourceBase + route;
}
