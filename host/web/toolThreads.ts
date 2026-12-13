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

const STORAGE_KEY = "t3-tools:threads:v1";
const NONE: ToolThreads = {};
const layouts: readonly unknown[] = ["tool", "split", "chat"];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
// Ids only: a path or a URL never passes.
const isId = (value: unknown): value is string =>
  typeof value === "string" && /^[\w.:-]{1,200}$/.test(value);
const isThreadKey = (value: string) => /^[^\s:/\\]{1,200}:[^\s/\\]{1,200}$/.test(value);

function readBinding(value: unknown): ToolBinding | null {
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

function parse(raw: string | null): ToolThreads {
  if (!raw) return NONE;
  try {
    const saved: unknown = JSON.parse(raw);
    if (!isRecord(saved)) return NONE;
    return Object.fromEntries(
      Object.entries(saved).flatMap(([key, value]) => {
        const thread = isThreadKey(key) ? readToolThread(value) : null;
        return thread ? [[key, thread]] : [];
      }),
    );
  } catch {
    return NONE;
  }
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
  let raw: string | null | undefined;
  let threads = NONE;

  function load() {
    let saved: string | null = null;
    try {
      saved = storage().getItem(STORAGE_KEY);
    } catch {
      // Storage can be blocked. Bindings then last until the window closes.
    }
    if (raw === undefined || saved !== raw) {
      raw = saved;
      threads = parse(saved);
    }
    return threads;
  }

  function write(key: string, thread: ToolThread) {
    // Never drop an old binding here. T3 may still list its thread, and nothing else records it.
    threads = { ...load(), [key]: thread };
    const next = JSON.stringify(threads);
    try {
      storage().setItem(STORAGE_KEY, next);
      raw = next;
    } catch {
      // Keep the binding in memory when storage is full or blocked.
    }
    for (const listener of listeners) listener();
  }

  const all = () => (raw === undefined ? load() : threads);
  const get = (key: string | null) =>
    key !== null && Object.hasOwn(all(), key) ? all()[key] : undefined;

  function change(key: string, changes: Partial<Pick<ToolThread, "binding" | "layout">>) {
    load();
    const thread = get(key);
    // A thread becomes a tool thread only through bind().
    if (thread) write(key, { ...thread, ...changes, updatedAt: now() });
  }

  return {
    all,
    get,
    bind(key: string, binding: ToolBinding) {
      const valid = readBinding(binding);
      if (!valid || !isThreadKey(key)) throw new Error("This tool cannot be linked to a thread.");
      write(key, { binding: valid, layout: "tool", updatedAt: now() });
    },
    /** Points a tool thread at another view or companion project. */
    update(key: string, binding: ToolBinding) {
      const valid = readBinding(binding);
      if (valid) change(key, { binding: valid });
    },
    setLayout(key: string, layout: ToolLayout) {
      change(key, { layout });
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Picks up what another window saved. */
    refresh(key: string | null) {
      if (key !== null && key !== STORAGE_KEY) return;
      const before = threads;
      if (load() !== before) for (const listener of listeners) listener();
    },
  };
}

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
