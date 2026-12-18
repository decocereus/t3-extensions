// Shared connections to the Tools companion on each thread's machine. Keep this module free of T3
// and browser imports, because Node tests run it directly. toolRelay.ts connects it to T3.

export type ToolRelay = {
  /** Whether the thread runs on another computer than this one. */
  readonly remote: boolean;
  /** The machine's name in T3. */
  readonly label: string;
  request<T>(action: string, body: object, signal?: AbortSignal): Promise<T>;
  release(): void;
};

export type RelayProblem =
  /** This is not the desktop app, or the machine does not let this app reach its ports. */
  | "UNSUPPORTED"
  /** This sign-in may not read files or open ports on the machine. */
  | "FORBIDDEN"
  /** The companion has not started there, or is too old to share threads. */
  | "NOT_RUNNING"
  | "OFFLINE"
  | "INVALID_THREAD";

/** `status` is set only when the companion itself refused the request. */
export type RelayError = Error & { code: string; status: number | undefined };

const relayError = (code: string, message: string, status?: number): RelayError =>
  Object.assign(new Error(message), { code, status });

export type Endpoint = { port: number; token: string };

export type Machine = {
  label: string;
  /** This app's own backend, which shares this computer with the app. */
  own: boolean;
  /** Why the machine cannot be used now. Checked before any request to it. */
  problem?: RelayProblem | undefined;
  keybindingsConfigPath: string;
};

/** Port forwards of the desktop app. */
export type PortBridge = {
  list(): Promise<readonly { environmentId: string; remotePort: number }[]>;
  open(environmentId: string, remotePort: number): Promise<{ localPort: number }>;
  stop(environmentId: string, remotePort: number): Promise<void>;
  /** The forward would only lead back to this computer. */
  isSameMachine(error: unknown): boolean;
};

export type RelayIo = {
  machine(environmentId: string): Machine | null;
  readFile(
    environmentId: string,
    input: { cwd: string; relativePath: string; allowMissing: true },
    signal: AbortSignal,
  ): Promise<{ contents: string; truncated: boolean; exists?: boolean | undefined }>;
  /** The `relay` of this computer's own companion, or undefined when it has none. */
  localRelay(signal: AbortSignal): Promise<unknown>;
  ports: PortBridge;
  storage: () => Pick<Storage, "getItem" | "setItem">;
  locks: LockManager;
  explain(problem: RelayProblem, label: string): string;
  fetch: typeof fetch;
  lingerMs?: number;
};

const BRIDGE_FILE = "Library/Application Support/T3 Extensions/extensions/bridge.json";
const READ_MS = 8_000;
const FORWARD_MS = 25_000;
const REQUEST_MS = 10_000;
// The companion holds a poll for 15 seconds, and a finished job can carry images.
const SLOW_MS: Readonly<Record<string, number>> = { poll: 30_000, finish: 60_000 };
const LINGER_MS = 15_000;
const OWNED_KEY = "t3-tools:forwards:v1";
const MAX_OWNED = 50;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** SHA-256 of the exact UTF-8 thread key, which names a thread without revealing its id. */
export async function threadHash(threadKey: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(threadKey));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The environment of a `environmentId:threadId` key. */
export function threadEnvironment(threadKey: string): string | null {
  const match = /^([^\s:/\\]{1,200}):[^\s/\\]{1,200}$/.exec(threadKey);
  return match ? match[1]! : null;
}

/** The only file this client reads on a thread's machine. It sits outside T3's own state. */
export function bridgeFile(keybindingsConfigPath: string) {
  const home = /^(\/.+)\/\.t3\/userdata\/keybindings\.json$/.exec(keybindingsConfigPath)?.[1];
  // T3 resolves `~` itself when its data lives somewhere else.
  const cwd = home && !home.split("/").includes("..") ? home : "~";
  return { cwd, relativePath: `${cwd}/${BRIDGE_FILE}`, allowMissing: true as const };
}

export function readEndpoint(value: unknown): Endpoint | null {
  if (!isRecord(value) || value.version !== 1) return null;
  const { port, token } = value;
  return Number.isInteger(port) &&
    (port as number) > 0 &&
    (port as number) < 65_536 &&
    typeof token === "string" &&
    /^[0-9a-f]{64}$/.test(token)
    ? { port: port as number, token }
    : null;
}

export function parseBridge(contents: string): Endpoint | null {
  if (contents.length > 1024) return null;
  try {
    return readEndpoint(JSON.parse(contents));
  } catch {
    return null;
  }
}

/** Waits a bounded time. A result that arrives too late goes to `discard`. */
async function within<T>(
  ms: number,
  run: (signal: AbortSignal) => Promise<T>,
  discard?: (late: T) => void,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const work = run(controller.signal);
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      controller.abort();
      reject(new Error("Timed out."));
    }, ms);
  });
  work.then(
    (value) => {
      if (expired) discard?.(value);
    },
    () => {},
  );
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

type Lease = { localPort: number; release(): Promise<void> };

/**
 * Forwards that Tools opened. The desktop app has one forward per port for every window, and keeps
 * it after a reload. A shared lock marks each window that uses one, so only the last window stops
 * it. A forward that was there before belongs to the user and is never stopped.
 */
export function createForwards({
  ports,
  storage,
  locks,
}: Pick<RelayIo, "ports" | "storage" | "locks">) {
  // Holds the record when storage is blocked.
  let remembered: string[] = [];
  const owned = () => {
    try {
      const saved: unknown = JSON.parse(storage().getItem(OWNED_KEY) ?? "[]");
      if (Array.isArray(saved))
        remembered = saved.filter((item): item is string => typeof item === "string");
    } catch {
      // Keep what this window remembers.
    }
    return remembered;
  };
  function record(key: string, own: boolean) {
    const others = owned().filter((item) => item !== key);
    remembered = own ? [...others, key].slice(-MAX_OWNED) : others;
    try {
      storage().setItem(OWNED_KEY, JSON.stringify(remembered));
    } catch {
      // This window still remembers it.
    }
  }
  const lockName = (key: string) => "t3-tools:forward:" + key;

  /** Marks the forward as used by this window until the returned function runs. */
  async function hold(key: string): Promise<() => Promise<void>> {
    let free = () => {};
    const held = new Promise<void>((resolve) => (free = resolve));
    let done: Promise<unknown> = Promise.resolve();
    await new Promise<void>((resolve, reject) => {
      done = locks.request(lockName(key), { mode: "shared" }, () => {
        resolve();
        return held;
      });
      done.catch(reject);
    });
    return async () => {
      free();
      await done;
    };
  }

  /** Forgets a forward that is gone, so a later forward on that port, maybe the user's, stays. */
  async function forget(key: string) {
    await locks.request(lockName(key), { ifAvailable: true }, (lock) => {
      if (lock) record(key, false);
    });
  }

  async function stopUnused(key: string, environmentId: string, remotePort: number) {
    await locks.request(lockName(key), { ifAvailable: true }, async (lock) => {
      if (!lock || !owned().includes(key)) return;
      await ports.stop(environmentId, remotePort);
      record(key, false);
    });
  }

  return {
    async open(environmentId: string, remotePort: number): Promise<Lease> {
      const key = `${environmentId}:${remotePort}`;
      const drop = await hold(key);
      try {
        const existing = (await ports.list()).filter(
          (item) => item.environmentId === environmentId,
        );
        for (const item of owned()) {
          const at = item.lastIndexOf(":");
          const port = Number(item.slice(at + 1));
          if (item.slice(0, at) === environmentId && !existing.some((f) => f.remotePort === port))
            void forget(item).catch(() => {});
        }
        const { localPort } = await ports.open(environmentId, remotePort);
        if (!existing.some((item) => item.remotePort === remotePort)) record(key, true);
        // The companion picks a new port each time it starts, so a reload can leave an old forward.
        for (const { remotePort: old } of existing)
          if (old !== remotePort)
            void stopUnused(`${environmentId}:${old}`, environmentId, old).catch(() => {});
        return {
          localPort,
          async release() {
            await drop();
            await stopUnused(key, environmentId, remotePort);
          },
        };
      } catch (error) {
        await drop();
        throw error;
      }
    },
  };
}

type Link = Endpoint & { base: string; remote: boolean; lease?: Lease };
type Peer = {
  users: number;
  link?: Link | undefined;
  /** The link failed, so read the machine's address again before the next request. */
  stale: boolean;
  opening?: Promise<Link> | undefined;
  linger?: ReturnType<typeof setTimeout> | undefined;
};

/** One connection per machine, shared by every thread on it. */
export function createRelayPool(io: RelayIo) {
  const forwards = createForwards(io);
  const peers = new Map<string, Peer>();

  const problem = (code: RelayProblem, label = "") => relayError(code, io.explain(code, label));
  const close = (link: Link | undefined) => void link?.lease?.release().catch(() => {});

  function usable(environmentId: string): Machine {
    const machine = io.machine(environmentId);
    if (!machine) throw problem("OFFLINE");
    if (machine.problem) throw problem(machine.problem, machine.label);
    return machine;
  }

  async function resolve(environmentId: string): Promise<Link> {
    const machine = usable(environmentId);
    const offline = () => problem("OFFLINE", machine.label);
    const direct = (endpoint: Endpoint): Link => ({
      ...endpoint,
      base: `http://127.0.0.1:${endpoint.port}/v1/${endpoint.token}/`,
      remote: false,
    });
    const local = await within(READ_MS, io.localRelay).then(readEndpoint, () => null);
    if (machine.own) {
      if (!local) throw problem("NOT_RUNNING", machine.label);
      return direct(local);
    }
    const file = await within(READ_MS, (signal) =>
      io.readFile(environmentId, bridgeFile(machine.keybindingsConfigPath), signal),
    ).catch(() => {
      throw offline();
    });
    const endpoint = file.exists === false || file.truncated ? null : parseBridge(file.contents);
    if (!endpoint) throw problem("NOT_RUNNING", machine.label);
    // A saved route can lead back to this computer, where a forward would loop.
    if (local?.token === endpoint.token) return direct(local);
    let lease: Lease;
    try {
      lease = await within(
        FORWARD_MS,
        () => forwards.open(environmentId, endpoint.port),
        (late) => void late.release().catch(() => {}),
      );
    } catch (error) {
      if (io.ports.isSameMachine(error)) return direct(endpoint);
      throw offline();
    }
    return {
      ...endpoint,
      base: `http://127.0.0.1:${lease.localPort}/v1/${endpoint.token}/`,
      remote: true,
      lease,
    };
  }

  const post = (link: Link, action: string, body: object, signal: AbortSignal) =>
    io.fetch(link.base + action, {
      method: "POST",
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });

  /** An address can outlive its companion, so a link counts only once the companion answers. */
  async function probe(link: Link, label: string) {
    let status: number;
    try {
      const response = await post(link, "lookup", { keys: [] }, AbortSignal.timeout(REQUEST_MS));
      ({ status } = response);
      await response.body?.cancel();
    } catch {
      throw problem("OFFLINE", label);
    }
    if (status >= 200 && status < 300) return;
    // Another companion now owns the port, or one too old to share threads answered.
    throw problem(status === 403 || status === 404 ? "NOT_RUNNING" : "OFFLINE", label);
  }

  async function connectTo(environmentId: string): Promise<Link> {
    const link = await resolve(environmentId);
    try {
      await probe(link, usable(environmentId).label);
      return link;
    } catch (error) {
      close(link);
      throw error;
    }
  }

  function open(environmentId: string, peer: Peer): Promise<Link> {
    if (peer.link && !peer.stale) return Promise.resolve(peer.link);
    peer.opening ??= connectTo(environmentId)
      .then((link) => {
        // Both links can share one forward, which then stays open for the requests still using it.
        close(peer.link);
        peer.link = link;
        peer.stale = false;
        // Everyone released it while it was opening.
        if (peer.users === 0) leave(environmentId, peer);
        return link;
      })
      .finally(() => (peer.opening = undefined));
    return peer.opening;
  }

  function leave(environmentId: string, peer: Peer) {
    clearTimeout(peer.linger);
    // Threads come and go quickly, so the connection waits for the next one.
    peer.linger = setTimeout(() => {
      if (peer.users > 0 || peer.opening) return;
      if (peers.get(environmentId) === peer) peers.delete(environmentId);
      close(peer.link);
      peer.link = undefined;
    }, io.lingerMs ?? LINGER_MS);
  }

  async function send<T>(
    environmentId: string,
    peer: Peer,
    action: string,
    body: object,
    signal: AbortSignal | undefined,
  ): Promise<T> {
    if (!/^[a-z]{1,20}$/.test(action)) throw relayError("INVALID_REQUEST", "Unknown request.");
    signal?.throwIfAborted();
    const { label } = usable(environmentId);
    const link = await open(environmentId, peer);
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(SLOW_MS[action] ?? REQUEST_MS);
    const failed = () => {
      if (peer.link === link) peer.stale = true;
    };
    let status: number;
    let reply: unknown;
    try {
      const response = await post(
        link,
        action,
        body,
        signal ? AbortSignal.any([signal, timeout]) : timeout,
      );
      ({ status } = response);
      reply = await response.json();
    } catch {
      signal?.throwIfAborted();
      // Never sent again here, because the companion may already have made the change.
      failed();
      throw problem("OFFLINE", label);
    }
    if (status >= 200 && status < 300 && isRecord(reply)) return reply as T;
    // A companion that restarted refuses the old token, and one that stops refuses everything.
    if (status === 403 || status === 503) failed();
    const { code, error } = isRecord(reply) ? reply : {};
    throw relayError(
      typeof code === "string" && /^[A-Z_]{1,60}$/.test(code) ? code : "REQUEST_FAILED",
      typeof error === "string" && error
        ? error.replaceAll(link.token, "").slice(0, 500)
        : io.explain("OFFLINE", label),
      status,
    );
  }

  return async function connect(threadKey: string): Promise<ToolRelay> {
    const environmentId = threadEnvironment(threadKey);
    if (!environmentId) throw problem("INVALID_THREAD");
    const { label } = usable(environmentId);
    let peer = peers.get(environmentId);
    if (!peer) peers.set(environmentId, (peer = { users: 0, stale: false }));
    const shared = peer;
    shared.users++;
    clearTimeout(shared.linger);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      shared.users--;
      if (shared.users === 0) leave(environmentId, shared);
    };
    try {
      const { remote } = await open(environmentId, shared);
      return {
        remote,
        label,
        async request<T>(action: string, body: object, signal?: AbortSignal) {
          if (released) throw problem("OFFLINE", label);
          return send<T>(environmentId, shared, action, body, signal);
        },
        release,
      };
    } catch (error) {
      release();
      throw error;
    }
  };
}
