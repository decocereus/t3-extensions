// Keeps tool threads the same on every device. The machine a thread runs on stores its binding, and
// each device keeps a local copy that works while that machine is away. Nothing here needs React or
// T3, so Node tests run it directly.
import type { ToolRelay } from "./toolRelayPool";
import type { ToolBinding, ToolThreadStore } from "./toolThreads";

/** A connected environment, with the threads that T3 lists there. */
export type SyncMachine = {
  environmentId: string;
  threads: readonly { key: string; updatedAt: string }[];
};

export type SyncIo = {
  store: ToolThreadStore;
  connect(threadKey: string): Promise<ToolRelay>;
  hash(threadKey: string): Promise<string>;
  readBinding(value: unknown): ToolBinding | null;
  /** Runs one task at a time across the app's windows. */
  exclusive(name: string, task: () => Promise<void>): Promise<unknown>;
  visible(): boolean;
  now?: () => number;
};

const MAX_KEYS = 100;
const SETTLE_MS = 300;
const LISTED_MS = 1_500;
const REFRESH_MS = 120_000;
const WAKE_MS = 30_000;
const RETRY_MS = 5_000;
const MAX_RETRY_MS = 300_000;
// Waiting is all that helps here, so do not keep asking a machine without Tools.
const LASTING: readonly unknown[] = ["UNSUPPORTED", "FORBIDDEN", "NOT_RUNNING"];

type Peer = {
  threads: SyncMachine["threads"];
  /** Threads compared since this machine connected. */
  seen: Set<string>;
  running: boolean;
  timer?: ReturnType<typeof setTimeout> | undefined;
  due: number;
  full: boolean;
  fullAt: number;
  /** When a return to this window may ask the machine again. */
  wakeAt: number;
  failures: number;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const statusOf = (error: unknown) => (isRecord(error) ? error.status : undefined);
const codeOf = (error: unknown) => (isRecord(error) ? error.code : undefined);

export function createToolSync(io: SyncIo) {
  const now = io.now ?? Date.now;
  const peers = new Map<string, Peer>();
  const hashes = new Map<string, Promise<string>>();
  let unsubscribe: (() => void) | undefined;

  function hash(key: string) {
    let known = hashes.get(key);
    if (!known) hashes.set(key, (known = io.hash(key)));
    return known;
  }
  const live = (id: string, peer: Peer) => peers.get(id) === peer;

  /** What the machine must still be told. T3 may have refused a new thread, so its tool waits. */
  function ready(id: string, peer: Peer) {
    const listed = new Set(peer.threads.map(({ key }) => key));
    return io.store.sync.owed(id).filter(({ key, binding }) => binding === null || listed.has(key));
  }
  const owes = (id: string, peer: Peer) => ready(id, peer).length > 0;

  async function pass(id: string, peer: Peer, full: boolean) {
    // A removal can be owed for a thread that T3 no longer lists.
    const key = peer.threads[0]?.key ?? ready(id, peer)[0]?.key;
    if (!key) return;
    // Held for one pass only, so a remote machine keeps no forward open between passes.
    const relay = await io.connect(key);
    try {
      if (live(id, peer)) await exchange(id, peer, full, relay);
    } finally {
      relay.release();
    }
  }

  async function exchange(id: string, peer: Peer, full: boolean, relay: ToolRelay) {
    const { sync } = io.store;
    const { threads } = peer;
    let refused: unknown;
    async function send(key: string, binding: ToolBinding | null) {
      try {
        await relay.request("bind", { key: await hash(key), binding });
        sync.settle(key, binding);
      } catch (error) {
        // The machine refused this one thread. The others can still go through.
        if (statusOf(error) === undefined) throw error;
        refused = error;
      }
    }

    for (const { key, binding } of ready(id, peer)) {
      if (!live(id, peer)) return;
      await send(key, binding);
    }
    const due = full ? threads : threads.filter(({ key }) => !peer.seen.has(key));
    for (let start = 0; start < due.length; start += MAX_KEYS) {
      const batch = due.slice(start, start + MAX_KEYS);
      const keys = await Promise.all(batch.map(({ key }) => hash(key)));
      if (!live(id, peer)) return;
      const { bindings } = await relay.request<{ bindings: unknown }>("lookup", { keys });
      if (!isRecord(bindings)) throw new Error("The companion sent an unknown reply.");
      for (const [index, { key, updatedAt }] of batch.entries()) {
        if (!live(id, peer)) return;
        peer.seen.add(key);
        const name = keys[index]!;
        const found = Object.hasOwn(bindings, name) ? io.readBinding(bindings[name]) : null;
        // An entry this version cannot read is not a removal.
        if (Object.hasOwn(bindings, name) && !found) continue;
        const local = sync.merge(key, found, updatedAt);
        if (local) await send(key, local);
      }
    }
    if (full) peer.fullAt = now();
    if (refused) throw refused;
  }

  async function run(id: string, peer: Peer) {
    peer.due = Number.POSITIVE_INFINITY;
    // Nobody can see another device's change in a hidden window, so only send this device's own.
    if (!io.visible() && peer.fullAt && !owes(id, peer)) return schedule(id, peer, REFRESH_MS);
    const full = peer.full || now() - peer.fullAt >= REFRESH_MS;
    peer.running = true;
    peer.full = false;
    let wait = REFRESH_MS;
    let quiet = WAKE_MS;
    try {
      await io.exclusive("t3-tools:sync:" + id, async () => {
        if (live(id, peer)) await pass(id, peer, full);
      });
      peer.failures = 0;
    } catch (error) {
      peer.full ||= full;
      const lasting = LASTING.includes(codeOf(error));
      wait = lasting ? MAX_RETRY_MS : Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** peer.failures);
      if (lasting) quiet = REFRESH_MS;
      peer.failures++;
    }
    peer.running = false;
    peer.wakeAt = now() + quiet;
    if (!live(id, peer)) return;
    // A change that arrived during the pass has already set an earlier time.
    const due = Math.min(peer.due, now() + wait);
    peer.due = Number.POSITIVE_INFINITY;
    schedule(id, peer, due - now());
  }

  function schedule(id: string, peer: Peer, delay: number) {
    const due = now() + Math.max(0, delay);
    // An earlier pass is already set, unless the clock has moved past it, as after sleep.
    if (due >= peer.due && peer.due > now()) return;
    peer.due = due;
    // run() picks up `due` when it ends.
    if (peer.running) return;
    clearTimeout(peer.timer);
    peer.timer = setTimeout(() => void run(id, peer), Math.max(0, delay));
  }

  // A failing machine keeps its own pace, so a change does not turn into rapid retries.
  function localChange() {
    for (const [id, peer] of peers)
      if (!peer.failures && owes(id, peer)) schedule(id, peer, SETTLE_MS);
  }

  return {
    /** The machines to keep in step. A machine that is no longer listed is released at once. */
    watch(machines: readonly SyncMachine[]) {
      const next = new Map(machines.map((machine) => [machine.environmentId, machine.threads]));
      for (const [id, peer] of peers) {
        if (next.has(id)) continue;
        peers.delete(id);
        clearTimeout(peer.timer);
      }
      for (const [id, threads] of next) {
        const removals = () => io.store.sync.owed(id).some(({ binding }) => binding === null);
        if (!threads.length && !peers.has(id) && !removals()) continue;
        let peer = peers.get(id);
        if (!peer) {
          peer = {
            threads,
            seen: new Set(),
            running: false,
            due: Number.POSITIVE_INFINITY,
            full: true,
            fullAt: 0,
            wakeAt: 0,
            failures: 0,
          };
          peers.set(id, peer);
          schedule(id, peer, LISTED_MS);
          continue;
        }
        const before = new Set(peer.threads.map(({ key }) => key));
        peer.threads = threads;
        // Only threads T3 just listed, and only where the companion answers.
        if (peer.fullAt && !peer.failures && threads.some(({ key }) => !before.has(key)))
          schedule(id, peer, LISTED_MS);
      }
      const listed = new Set(machines.flatMap(({ threads }) => threads.map(({ key }) => key)));
      for (const key of hashes.keys()) if (!listed.has(key)) hashes.delete(key);
      if (peers.size) unsubscribe ??= io.store.subscribe(localChange);
      else {
        unsubscribe?.();
        unsubscribe = undefined;
      }
    },
    /** The window is in front again, so another device may have made changes. */
    wake() {
      for (const [id, peer] of peers)
        if (now() >= peer.wakeAt) {
          peer.full = true;
          schedule(id, peer, 0);
        }
    },
  };
}
