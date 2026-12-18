// Shares started with Ask agent in Studio, per thread. The agent only ever gets an alias. Its calls
// are fetched here, checked, and run against Studio on this device, so stopping the loop below ends
// the agent's access even when the other machine cannot be reached.
import {
  noteScene,
  parseStudioBrief,
  shareNote,
  stripToolContext,
  viewName,
  viewNote,
  type StudioBrief,
} from "./contextNote.ts";
import {
  readJob,
  resolveCall,
  safeText,
  shapeReply,
  toolState,
  type LibraryFacts,
  type StudioCall,
} from "./contextStudio.ts";

/** The part of ToolRelay in toolRelay.ts that a share uses. */
export type Relay = {
  remote: boolean;
  label: string;
  request<T>(action: string, body: object, signal?: AbortSignal): Promise<T>;
  release(): void;
};
/** The same fields as ToolBinding in toolThreads.ts. */
export type Binding = { libraryId: string; projectId: string; viewId: string };
export type ShareIo = {
  studio(call: StudioCall, options?: { check?: boolean; signal?: AbortSignal }): Promise<unknown>;
  connect(threadKey: string): Promise<Relay>;
  hash(threadKey: string): Promise<string>;
  random(bytes: number): string;
  now(): number;
  /** Rejects when the signal aborts. */
  wait(ms: number, signal?: AbortSignal): Promise<void>;
  /**
   * The thread's saved tool, or null for an ordinary thread. Without it, every thread counts as
   * linked to the tool its chat reports.
   */
  binding?(threadKey: string): Binding | null;
  /** Whether the thread's machine is another computer than this one, when T3 knows. */
  remote?(threadKey: string): boolean | undefined;
  /** The companion's projects and tools on this device, or null when it is not running. */
  library?(signal: AbortSignal): Promise<LibraryFacts | null>;
};

/** The agent can reach Studio only in "ready" and "reconnecting". */
export type Phase =
  | "connecting"
  | "ready"
  | "reconnecting"
  | "approval"
  | "changed"
  | "switched"
  | "expired"
  | "ended"
  | "disconnected"
  | "failed"
  | "stopping";
type Place = "here" | "agent";
export type ShareView = Pick<StudioBrief, "shot" | "count" | "time"> & {
  phase: Phase;
  /** Which machine the problem is on. */
  place: Place;
  detail: string;
  /** The agent's machine, once known. */
  machine: string;
  remote: boolean;
  expiresAt: number;
  canRetry: boolean;
  /** Studio is still running something that the agent asked for. */
  busy: boolean;
  /** Earlier shots that the agent can still use. */
  older: number;
};
export type ContextView = { share: ShareView | null };

// Studio forgets a scene after an hour. End a little earlier, so the agent gets a clear answer.
const LIFE_MS = 59 * 60_000;
const CHECK_MS = 5_000;
const CHECK_STALE_MS = 30_000;
const RELAY_STALE_MS = 45_000;
const GIVE_UP_MS = 60_000;
const UNMOUNT_MS = 5_000;
const REVOKE_MS = 5_000;
const MAX_OLDER = 3;
const MAX_WAITING = 16;
// What a chat says about its tool is read again at most this often, and dropped once it is old.
const FACTS_MS = 15_000;
const FACTS_STALE_MS = 120_000;
const LIVE: Phase[] = ["connecting", "ready", "reconnecting"];
const RETRY: Phase[] = ["approval", "ended", "disconnected", "failed"];
const UNDELIVERED =
  "Studio finished, but its reply could not be delivered. Check the timeline before repeating an edit.";
const BUSY = "Studio is busy. Nothing was changed.";
const EMPTY: ContextView = { share: null };

/** Why a share stopped, as an error that the loops below can throw. */
type Ended = Error & { phase: Phase; place: Place; detail: string };
const ENDED = new WeakSet<Ended>();
function ended(phase: Phase, place: Place, detail = ""): Ended {
  const error = Object.assign(new Error(phase), { phase, place, detail });
  ENDED.add(error);
  return error;
}
const isEnded = (error: unknown): error is Ended =>
  error instanceof Error && ENDED.has(error as Ended);

/** Compares bindings by value. Null is an ordinary thread. */
const bindingKey = (binding: Binding | null) =>
  binding ? JSON.stringify([binding.libraryId, binding.projectId, binding.viewId]) : null;

function explain(error: unknown, place: Place): Ended {
  if (isEnded(error)) return error;
  const {
    status,
    code,
    message = "",
  } = (error ?? {}) as Partial<{
    status: number;
    code: string;
    message: string;
  }>;
  const detail = safeText(message, "");
  const as = (phase: Phase) => ended(phase, place, detail);
  if (
    code === "MCP_NOT_APPROVED" ||
    code === "STUDIO_UNAVAILABLE" ||
    (place === "here" && code === "NOT_FOUND")
  )
    return as("approval");
  if (code === "SHARE_ENDED" || code === "SCENE_TAKEN") return as("ended");
  if (place === "here" && /\b(?:cut|timeline) changed\b/i.test(message)) return as("changed");
  if (code === "SCENE_NOT_SHARED" || (place === "here" && /share this scene again/i.test(message)))
    return as("expired");
  const passing = code === "POLL_REPLACED" || code === "UPDATE_IN_PROGRESS";
  return as(!status || status >= 500 || passing ? "disconnected" : "failed");
}

type Share = {
  brief: StudioBrief;
  threadKey: string;
  /** The thread's tool when the user shared. A share never outlives a switch to another one. */
  binding: string | null;
  phase: Phase;
  place: Place;
  detail: string;
  machine: string;
  remote: boolean;
  alias: string;
  owner: string;
  /** Its alias was put in a message, which may have been sent. */
  used: boolean;
  expiresAt: number;
  /** When Studio last confirmed the scene, and when the agent's machine last answered. */
  checkedAt: number;
  heardAt: number;
  studioUp: boolean;
  relayUp: boolean;
  running: number;
  control: AbortController;
  relay: Relay | null;
};
type Mount = { viewId: string | undefined; visible: boolean };
type Facts = {
  binding: string;
  at: number;
  remote: boolean | undefined;
  state: ReturnType<typeof toolState> | null;
};
type Entry = {
  current: Share | null;
  older: Share[];
  /** Stopped by the user while Studio was still running a call. */
  stopping: Share[];
  mounts: Map<symbol, Mount>;
  leaving: AbortController | null;
  view: ContextView;
  facts: Facts | null;
  reading: AbortController | null;
};

export function createToolContexts(io: ShareIo) {
  const entries = new Map<string, Entry>();
  const listeners = new Set<() => void>();

  function open(threadKey: string): Entry {
    const known = entries.get(threadKey);
    if (known) return known;
    const entry: Entry = {
      current: null,
      older: [],
      stopping: [],
      mounts: new Map(),
      leaving: null,
      view: EMPTY,
      facts: null,
      reading: null,
    };
    entries.set(threadKey, entry);
    return entry;
  }

  function changed(threadKey: string) {
    const entry = entries.get(threadKey);
    if (!entry) return;
    entry.stopping = entry.stopping.filter((share) => share.running > 0);
    const share = entry.current ?? entry.stopping.at(-1) ?? null;
    const view: ContextView = {
      share: share && {
        shot: share.brief.shot,
        count: share.brief.count,
        time: share.brief.time,
        phase: share.phase,
        place: share.place,
        detail: share.detail,
        machine: share.machine,
        remote: share.remote,
        expiresAt: share.expiresAt,
        canRetry: RETRY.includes(share.phase) && io.now() < share.expiresAt,
        busy: share.running > 0 || entry.stopping.length > 0,
        older: entry.older.length,
      },
    };
    const idle = !view.share && !entry.mounts.size && !entry.leaving;
    if (idle) {
      entry.reading?.abort();
      entries.delete(threadKey);
    }
    // Keeping the same object lets React skip updates that show nothing new.
    if (JSON.stringify(view) === JSON.stringify(entry.view)) return;
    entry.view = view;
    for (const listener of listeners) listener();
  }

  function settle(share: Share) {
    if (!LIVE.includes(share.phase)) return;
    if (share.studioUp && share.relayUp) share.phase = "ready";
    else if (share.phase === "ready") share.phase = "reconnecting";
    changed(share.threadKey);
  }

  /** Gives up the connection. Revoking first tells the agent's machine not to wait for the lease. */
  async function detach(share: Share, revoke: boolean) {
    const { relay, alias, owner } = share;
    share.relay = null;
    if (!relay) return;
    try {
      if (revoke)
        await relay.request("revoke", { scene: alias, owner }, AbortSignal.timeout(REVOKE_MS));
    } catch {
      // Nothing polls for this alias any more, so its lease runs out by itself.
    } finally {
      relay.release();
    }
  }

  function end(share: Share, phase: Phase, place: Place = "here", detail = "") {
    Object.assign(share, { phase, place, detail, studioUp: false, relayUp: false });
    share.control.abort();
    void detach(share, true);
  }

  /** Confirms that Studio still allows agents and still has this exact cut. Reads only. */
  async function check(share: Share) {
    const { signal } = share.control;
    if (io.now() >= share.expiresAt) throw ended("expired", "here");
    const { scene } = share.brief;
    const reply = await io.studio(
      { name: "studio_scene", arguments: { scene } },
      { check: true, signal },
    );
    signal.throwIfAborted();
    shapeReply("studio_scene", reply, false);
    share.checkedAt = io.now();
    share.studioUp = true;
    settle(share);
  }

  async function watch(share: Share) {
    const { signal } = share.control;
    for (;;) {
      await io.wait(CHECK_MS, signal);
      try {
        await check(share);
      } catch (error) {
        signal.throwIfAborted();
        const reason = explain(error, "here");
        const passing = reason.phase === "disconnected";
        if (!passing || io.now() - share.checkedAt > GIVE_UP_MS) throw reason;
        share.studioUp = false;
        settle(share);
      }
    }
  }

  async function answer(share: Share, id: string, body: object) {
    const { signal } = share.control;
    const send = (reply: object) => {
      if (!share.relay) throw Error("Not connected.");
      const { alias: scene, owner } = share;
      return share.relay.request("finish", { scene, owner, id, ...reply }, signal);
    };
    try {
      await send(body);
    } catch (error) {
      const { status, code } = (error ?? {}) as { status?: number; code?: string };
      if (signal.aborted || code === "JOB_EXPIRED" || code === "SHARE_ENDED") return;
      // Sends the answer again, never the call. A refused answer is replaced by one that fits.
      const refused = status !== undefined && status < 500;
      await io.wait(1000, signal);
      await send(refused ? { error: UNDELIVERED } : body);
    }
  }

  async function perform(share: Share, value: StudioCall & { id: string }) {
    const { signal } = share.control;
    const { alias, brief, remote } = share;
    let body: object;
    try {
      const call = resolveCall(value, alias, brief.scene);
      // No signal here. Studio finishes what it started, and the chip says so.
      body = { result: shapeReply(call.name, await io.studio(call), remote) };
    } catch (error) {
      body = { error: safeText(error) };
    }
    if (!signal.aborted) await answer(share, value.id, body);
  }

  async function serve(share: Share, relay: Relay, heard: () => void) {
    const { signal } = share.control;
    const { alias: scene, owner } = share;
    const seen = new Set<string>();
    let order = Promise.resolve();
    for (;;) {
      const asked = io.now();
      const reply = await relay.request<{ job?: unknown }>("poll", { scene, owner }, signal);
      signal.throwIfAborted();
      heard();
      const job = readJob(reply?.job);
      if (!job || seen.has(job.id)) {
        if (io.now() - asked < 1000) await io.wait(1000, signal);
        continue;
      }
      seen.add(job.id);
      if (share.running >= MAX_WAITING) {
        void answer(share, job.id, { error: BUSY }).catch(() => {});
        continue;
      }
      share.running++;
      changed(share.threadKey);
      const run = async () => {
        try {
          // Calls still waiting when the user stops sharing never start.
          if (!signal.aborted) await perform(share, job);
        } catch {
          // The agent's machine reports an answer that never arrives.
        } finally {
          share.running--;
          changed(share.threadKey);
        }
      };
      // Calls run in the order they arrive. Polling goes on meanwhile, because it renews the lease.
      if (job.name === "studio_export") void run();
      else order = order.then(run);
    }
  }

  async function link(share: Share) {
    const { signal } = share.control;
    const key = await io.hash(share.threadKey);
    let first = true;
    let delay = 1000;
    const heard = () => {
      delay = 1000;
      share.heardAt = io.now();
      share.relayUp = true;
      settle(share);
    };
    for (;;) {
      try {
        const relay = await io.connect(share.threadKey);
        if (signal.aborted) relay.release();
        signal.throwIfAborted();
        share.relay = relay;
        share.remote = relay.remote;
        share.machine = safeText(relay.label, "").slice(0, 60);
        const { alias: scene, owner } = share;
        await relay.request("register", { key, scene, owner }, signal);
        signal.throwIfAborted();
        if (first) heard();
        first = false;
        share.relayUp = true;
        settle(share);
        await serve(share, relay, heard);
      } catch (error) {
        signal.throwIfAborted();
        const reason = explain(error, "agent");
        if (first || reason.phase !== "disconnected" || io.now() - share.heardAt > GIVE_UP_MS)
          throw reason;
        share.relayUp = false;
        settle(share);
      }
      await detach(share, false);
      await io.wait(delay, signal);
      delay = Math.min(delay * 2, 8000);
    }
  }

  /** Runs a share until it ends. Every run has a new alias, because an ended one is never reused. */
  async function start(share: Share) {
    const control = new AbortController();
    Object.assign(share, {
      control,
      alias: io.random(16),
      owner: io.random(32),
      used: false,
      phase: "connecting",
      detail: "",
      studioUp: false,
      relayUp: false,
    });
    changed(share.threadKey);
    try {
      await check(share).catch((error: unknown) => {
        throw explain(error, "here");
      });
      await Promise.all([watch(share), link(share)]);
    } catch (error) {
      // An aborted run was stopped, replaced or retried, and that code already set its state.
      if (control.signal.aborted) return;
      const { phase, place, detail } = explain(error, "here");
      end(share, phase, place, detail);
      const entry = entries.get(share.threadKey);
      if (entry) entry.older = entry.older.filter((item) => item !== share);
      changed(share.threadKey);
    }
  }

  const linked = (threadKey: string) => (io.binding ? io.binding(threadKey) : undefined);

  const usable = (share: Share) => {
    const now = io.now();
    return (
      share.phase === "ready" &&
      (!io.binding || bindingKey(linked(share.threadKey) ?? null) === share.binding) &&
      now < share.expiresAt &&
      now - share.checkedAt < CHECK_STALE_MS &&
      now - share.heardAt < RELAY_STALE_MS
    );
  };

  /**
   * Ends the thread's shares when its tool changed: another project or view, or no tool at all.
   * Called whenever saved tools change, and before every message.
   */
  function follow(threadKey: string) {
    const entry = entries.get(threadKey);
    if (!entry || !io.binding) return;
    const now = bindingKey(io.binding(threadKey));
    if (entry.facts && entry.facts.binding !== now) {
      entry.reading?.abort();
      entry.reading = null;
      entry.facts = null;
    }
    const shares = [...entry.older, ...(entry.current ? [entry.current] : [])];
    if (!shares.some((share) => share.binding !== now)) return;
    // Removing the tool from the thread ends everything, as Stop sharing does.
    if (now === null) {
      stop(threadKey);
      return;
    }
    for (const share of shares)
      if (share.binding !== now && LIVE.includes(share.phase)) end(share, "switched");
    entry.older = entry.older.filter((share) => share.binding === now);
    changed(threadKey);
  }

  /** Reads what the chat's note can say about its tool, in the background. */
  function learn(threadKey: string) {
    const entry = entries.get(threadKey);
    const binding = io.binding?.(threadKey);
    if (!entry || !binding || entry.reading) return;
    const key = bindingKey(binding) ?? "";
    if (entry.facts?.binding === key && io.now() - entry.facts.at < FACTS_MS) return;
    const reading = new AbortController();
    entry.reading = reading;
    const read: Promise<LibraryFacts | null | undefined> = io.library
      ? io.library(reading.signal)
      : Promise.resolve(undefined);
    read.then(
      (library) => {
        if (reading.signal.aborted) return;
        entry.reading = null;
        entry.facts = {
          binding: key,
          at: io.now(),
          remote: io.remote?.(threadKey),
          state: library === undefined ? null : toolState(library, binding),
        };
      },
      () => {
        if (entry.reading === reading) entry.reading = null;
      },
    );
  }

  function stop(threadKey: string) {
    const entry = entries.get(threadKey);
    if (!entry) return;
    const shares = [...entry.older, ...(entry.current ? [entry.current] : [])];
    for (const share of shares) end(share, "stopping");
    entry.current = null;
    entry.older = [];
    entry.stopping.push(...shares);
    changed(threadKey);
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    get: (threadKey: string): ContextView => entries.get(threadKey)?.view ?? EMPTY,

    /** Starts a share from Studio's own brief. Returns false for any other extension or text. */
    accept(threadKey: string, text: string, extensionId: string | undefined): boolean {
      const brief = extensionId === "studio" ? parseStudioBrief(text) : null;
      if (!brief) return false;
      const entry = open(threadKey);
      follow(threadKey);
      const previous = entry.current;
      // A run may still be using the previous shot, so a new one does not end it.
      if (previous && previous.used && LIVE.includes(previous.phase)) entry.older.push(previous);
      else if (previous) {
        end(previous, "stopping");
        entry.stopping.push(previous);
      }
      for (const share of entry.older.splice(0, Math.max(0, entry.older.length - MAX_OLDER))) {
        end(share, "stopping");
        entry.stopping.push(share);
      }
      const now = io.now();
      const share: Share = {
        brief,
        threadKey,
        binding: bindingKey(linked(threadKey) ?? null),
        phase: "connecting",
        place: "here",
        detail: "",
        machine: "",
        remote: false,
        alias: "",
        owner: "",
        used: false,
        expiresAt: now + LIFE_MS,
        checkedAt: now,
        heardAt: now,
        studioUp: false,
        relayUp: false,
        running: 0,
        control: new AbortController(),
        relay: null,
      };
      entry.current = share;
      void start(share);
      return true;
    },

    retry(threadKey: string) {
      follow(threadKey);
      const share = entries.get(threadKey)?.current;
      if (share && RETRY.includes(share.phase) && io.now() < share.expiresAt) void start(share);
    },
    stop,
    /** Call when saved tools change. A share ends when its thread moves to another tool. */
    follow() {
      for (const threadKey of entries.keys()) follow(threadKey);
    },
    stopAll() {
      for (const threadKey of entries.keys()) stop(threadKey);
    },

    /** Ends the thread's shares shortly after its last chat closes. Reopening it sooner keeps them. */
    mount(threadKey: string, mount: Mount) {
      const id = Symbol(threadKey);
      const entry = open(threadKey);
      entry.leaving?.abort();
      entry.leaving = null;
      entry.mounts.set(id, mount);
      follow(threadKey);
      if (mount.viewId) learn(threadKey);
      return () => {
        entry.mounts.delete(id);
        if (entry.mounts.size) return;
        const leaving = new AbortController();
        entry.leaving = leaving;
        io.wait(UNMOUNT_MS, leaving.signal).then(
          () => {
            entry.leaving = null;
            stop(threadKey);
            changed(threadKey);
          },
          () => {},
        );
      };
    },

    /**
     * Returns a note that `annotate` made earlier if it may still go out, or "". A shot's alias must
     * still be live in this thread. Another alias is never put in its place.
     */
    keep(threadKey: string, note: string): string {
      if (!note || stripToolContext(note) !== "") return "";
      const alias = noteScene(note);
      if (!alias) return io.binding?.(threadKey) === null ? "" : note;
      const entry = entries.get(threadKey);
      if (!entry) return "";
      follow(threadKey);
      const shares = [...entry.older, ...(entry.current ? [entry.current] : [])];
      return shares.some((share) => share.alias === alias && usable(share)) ? note : "";
    },

    /** Adds the note for this message, or returns the same text. Never throws. */
    annotate(threadKey: string, text: string, options: { view: boolean }): string {
      const entry = entries.get(threadKey);
      if (!entry || /^\s*\/[\w:.-]+(?:\s|$)/.test(text)) return text;
      follow(threadKey);
      const mounts = [...entry.mounts.values()];
      const visible = mounts.some((mount) => mount.visible);
      const share = entry.current;
      if (share && usable(share)) {
        share.used = true;
        const { alias: scene, remote } = share;
        return text + shareNote(share.brief, { scene, visible, remote });
      }
      // Only a chat that shows its tool says so, and only while the thread is still linked to it.
      const shown = mounts.find(({ viewId }) => viewId)?.viewId;
      const saved = linked(threadKey);
      const viewId = saved === undefined ? shown : saved && shown && saved.viewId;
      if (!options.view || !viewId || !text.trim()) return text;
      learn(threadKey);
      const facts = entry.facts;
      const fresh = facts && saved && io.now() - facts.at < FACTS_STALE_MS ? facts : null;
      return (
        text +
        viewNote({
          name: viewName(viewId),
          visible,
          remote: fresh?.remote,
          project: fresh?.state?.project,
          access: fresh?.state?.access,
        })
      );
    },
  };
}
