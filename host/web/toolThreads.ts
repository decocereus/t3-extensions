/** Which tool view, in which companion project, a native T3 thread belongs to. */
export type ToolBinding = {
  libraryId: string;
  projectId: string;
  viewId: string;
};

/** `tool` fills the main pane, `split` adds the chat beside it, and `chat` closes the tool. */
export type ToolLayout = "tool" | "split" | "chat";

export type ToolThread = {
  readonly binding: ToolBinding;
  readonly layout: ToolLayout;
  readonly updatedAt: string;
};

type ToolThreads = Readonly<Record<string, ToolThread>>;
type BindingStorage = Pick<Storage, "getItem" | "setItem">;

/** What this device knows about the thread's machine, which keeps the binding for other devices. */
type SyncNote = {
  /** The binding that machine had when this device last looked. */
  readonly base?: ToolBinding;
  /** A choice made here that the machine has not received yet. */
  readonly pending?: "bind" | "remove";
};

const STORAGE_KEY = "t3-tools:threads:v1";
const SYNC_KEY = "t3-tools:sync:v1";
const layouts: readonly unknown[] = ["tool", "split", "chat"];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
// Ids only: a path or a URL never passes.
const isId = (value: unknown): value is string =>
  typeof value === "string" && /^[\w.:-]{1,200}$/.test(value);
const isThreadKey = (value: string) => /^[^\s:/\\]{1,200}:[^\s/\\]{1,200}$/.test(value);

export function readBinding(value: unknown): ToolBinding | null {
  if (!isRecord(value)) return null;
  const { libraryId, projectId, viewId } = value;
  return isId(libraryId) && isId(projectId) && isId(viewId)
    ? { libraryId, projectId, viewId }
    : null;
}

function readToolThread(value: unknown): ToolThread | null {
  if (!isRecord(value)) return null;
  const binding = readBinding(value.binding);
  const { layout, updatedAt } = value;
  if (!binding || typeof updatedAt !== "string" || Number.isNaN(Date.parse(updatedAt))) return null;
  return { binding, layout: layouts.includes(layout) ? (layout as ToolLayout) : "tool", updatedAt };
}

function readNote(value: unknown): SyncNote | null {
  if (!isRecord(value)) return null;
  const base = readBinding(value.base);
  const pending = value.pending === "bind" || value.pending === "remove" ? value.pending : null;
  return base || pending ? { ...(base && { base }), ...(pending && { pending }) } : null;
}

const sameBinding = (a: ToolBinding | null | undefined, b: ToolBinding | null | undefined) =>
  a === b ||
  (!!a &&
    !!b &&
    a.libraryId === b.libraryId &&
    a.projectId === b.projectId &&
    a.viewId === b.viewId);

/** One localStorage record by thread key. Every window of the app shares it. */
function createRecord<T>(
  storage: () => BindingStorage,
  storageKey: string,
  read: (value: unknown) => T | null,
) {
  let raw: string | null | undefined;
  let values: Readonly<Record<string, T>> = {};

  function parse(text: string | null): Readonly<Record<string, T>> {
    if (!text) return {};
    try {
      const saved: unknown = JSON.parse(text);
      if (!isRecord(saved)) return {};
      return Object.fromEntries(
        Object.entries(saved).flatMap(([key, value]) => {
          const item = isThreadKey(key) ? read(value) : null;
          return item ? [[key, item]] : [];
        }),
      );
    } catch {
      return {};
    }
  }
  function load() {
    let saved: string | null = null;
    try {
      saved = storage().getItem(storageKey);
    } catch {
      // Storage can be blocked. Values then last until the window closes.
    }
    if (raw === undefined || saved !== raw) {
      raw = saved;
      values = parse(saved);
    }
    return values;
  }
  return {
    load,
    all: () => (raw === undefined ? load() : values),
    get: (key: string): T | undefined => {
      const all = raw === undefined ? load() : values;
      return Object.hasOwn(all, key) ? all[key] : undefined;
    },
    set(key: string, value: T | null) {
      const { [key]: _, ...others } = load();
      values = value === null ? others : { ...load(), [key]: value };
      const next = JSON.stringify(values);
      try {
        storage().setItem(storageKey, next);
        raw = next;
      } catch {
        // Keep the value in memory when storage is full or blocked.
      }
    },
  };
}

/**
 * The tool threads of this device, by `environmentId:threadId`. A thread is a tool thread only
 * when it is listed here, so its title, project or messages never decide it.
 */
export function createToolThreads(
  storage: () => BindingStorage,
  now = () => new Date().toISOString(),
) {
  const listeners = new Set<() => void>();
  const threads = createRecord(storage, STORAGE_KEY, readToolThread);
  const notes = createRecord(storage, SYNC_KEY, readNote);

  const get = (key: string | null) => (key === null ? undefined : threads.get(key));
  const changed = () => {
    for (const listener of listeners) listener();
  };
  /** Reads what other windows saved. Whoever reads it first tells the listeners. */
  const load = () => {
    const before = [threads.all(), notes.all()];
    notes.load();
    const all = threads.load();
    if (all !== before[0] || notes.all() !== before[1]) changed();
    return all;
  };
  const save = (key: string, thread: ToolThread | null) => {
    threads.set(key, thread);
    changed();
  };
  // Other windows must never see a local choice without its note, so the note is saved first.
  const choose = (key: string, pending: "bind" | "remove") =>
    notes.set(key, { ...notes.get(key), pending });

  /** The local choice that the thread's machine still needs: a binding, or null for a removal. */
  function owed(key: string): ToolBinding | null | undefined {
    const pending = notes.get(key)?.pending;
    return pending === "remove" ? null : pending && get(key)?.binding;
  }

  return {
    all: threads.all,
    get,
    /** Turns a thread into a tool thread, as the user asked. */
    bind(key: string, binding: ToolBinding, layout: ToolLayout = "tool") {
      const valid = readBinding(binding);
      if (!valid || !isThreadKey(key)) throw new Error("This tool cannot be linked to a thread.");
      choose(key, "bind");
      save(key, { binding: valid, layout, updatedAt: now() });
    },
    /** Points a tool thread at another view or companion project. */
    update(key: string, binding: ToolBinding) {
      const valid = readBinding(binding);
      load();
      const thread = get(key);
      if (!valid || !thread) return;
      if (!sameBinding(valid, thread.binding)) choose(key, "bind");
      save(key, { ...thread, binding: valid, updatedAt: now() });
    },
    /** Makes a thread ordinary again on every device. Its chat and the companion project stay. */
    remove(key: string) {
      load();
      if (!get(key)) return;
      choose(key, "remove");
      save(key, null);
    },
    /** Layouts stay on this device. */
    setLayout(key: string, layout: ToolLayout) {
      load();
      const thread = get(key);
      // A thread becomes a tool thread only through bind() or its own machine.
      if (thread) save(key, { ...thread, layout, updatedAt: now() });
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Picks up what another window saved. */
    refresh(key: string | null) {
      if (key === null || key === STORAGE_KEY || key === SYNC_KEY) load();
    },
    sync: {
      /** Choices made here for threads of one environment that its machine has not received. */
      owed(environmentId: string) {
        load();
        return Object.keys(notes.all()).flatMap((key) => {
          const binding = key.startsWith(environmentId + ":") ? owed(key) : undefined;
          return binding === undefined ? [] : [{ key, binding }];
        });
      },
      /** The machine accepted `sent`. A choice made since then is still owed. */
      settle(key: string, sent: ToolBinding | null) {
        load();
        const choice = owed(key);
        const pending =
          choice !== undefined && !sameBinding(choice, sent) ? notes.get(key)?.pending : undefined;
        notes.set(
          key,
          sent || pending ? { ...(sent && { base: sent }), ...(pending && { pending }) } : null,
        );
      },
      /**
       * Applies what the machine has for a thread, where null means no binding. Returns a binding
       * from before devices shared them, which the machine should get. Never replaces a choice
       * that is still owed.
       */
      merge(key: string, remote: ToolBinding | null, updatedAt = now()): ToolBinding | undefined {
        load();
        const note = notes.get(key);
        const thread = get(key);
        if (owed(key) !== undefined || !isThreadKey(key)) return undefined;
        if (!remote) {
          if (!thread) {
            if (note) notes.set(key, null);
            return undefined;
          }
          if (!note?.base) return thread.binding;
          // Another device removed the tool.
          notes.set(key, null);
          save(key, null);
          return undefined;
        }
        const seen = sameBinding(note?.base, remote);
        if (thread && seen) return undefined;
        notes.set(key, { base: remote });
        // Before the first comparison a different local binding was made on purpose, so it stays.
        if (thread && (!note?.base || sameBinding(thread.binding, remote))) return undefined;
        save(key, {
          binding: remote,
          // A tool found on another device never covers a chat that may be open here.
          layout: thread?.layout ?? "chat",
          updatedAt: thread?.updatedAt ?? updatedAt,
        });
        return undefined;
      },
    },
  };
}

export type ToolThreadStore = ReturnType<typeof createToolThreads>;

/**
 * Creates a native thread that is already bound to its tool, so a lost reply or a closed page
 * cannot leave it as an ordinary chat. A failed reply counts as success only once T3 lists the
 * thread. Otherwise the binding stays, in case the thread arrives later. It shows nothing alone.
 */
export async function createBoundThread(io: {
  bind: () => void;
  dispatch: () => Promise<void>;
  waitForShell: () => Promise<boolean>;
}) {
  io.bind();
  try {
    await io.dispatch();
  } catch (error) {
    if (await io.waitForShell()) return;
    throw error;
  }
  await io.waitForShell();
}

export type RecentTool = {
  key: string;
  title: string;
  viewId: string;
  projectId: string;
  libraryId: string;
  updatedAt: string;
};

export const MAX_RECENT_TOOLS = 20;

/** The latest tool threads that T3 still lists, named as T3 names them, newest first. */
export function recentTools(
  threads: ToolThreads,
  shells: readonly { key: string; title: string }[],
): RecentTool[] {
  return shells
    .flatMap(({ key, title }) => {
      const thread = Object.hasOwn(threads, key) ? threads[key] : undefined;
      return thread ? [{ key, title, ...thread.binding, updatedAt: thread.updatedAt }] : [];
    })
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, MAX_RECENT_TOOLS);
}
