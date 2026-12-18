// Checks one agent call before it reaches Studio, and its reply before it leaves this device.

type Check = (value: unknown) => boolean;
type Fields = Record<string, { check: Check; required?: boolean }>;
export type StudioCall = { name: string; arguments: Record<string, unknown> };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const number: Check = (value) => typeof value === "number" && Number.isFinite(value);
const seconds: Check = (value) => number(value) && Number(value) >= 0;
const volume: Check = (value) => seconds(value) && Number(value) <= 1;
const shot: Check = (value) => Number.isInteger(value) && Number(value) >= 1;
const oneOf =
  (...values: string[]): Check =>
  (value) =>
    typeof value === "string" && values.includes(value);

const fits = (value: unknown, fields: Fields) =>
  isRecord(value) &&
  Object.entries(value).every(
    ([key, item]) => Object.hasOwn(fields, key) && fields[key]?.check(item),
  ) &&
  Object.entries(fields).every(([key, { required }]) => !required || Object.hasOwn(value, key));

const OPERATION: Fields = {
  action: {
    check: oneOf("split", "duplicate", "remove", "move", "replace", "adjust"),
    required: true,
  },
  shot: { check: shot },
  at: { check: number },
  to: { check: shot },
  asset: { check: (value) => typeof value === "string" && value.length <= 200 },
  start: { check: number },
  end: { check: number },
  volume: { check: volume },
};

// The same tools as plugins/studio/server/tools.json. A test compares the two.
export const STUDIO_TOOLS: Record<string, Fields> = {
  studio_timeline: {},
  studio_scene: {},
  studio_undo: {},
  studio_frame: { seconds: { check: seconds } },
  studio_edit: {
    start: { check: seconds },
    end: { check: seconds },
    volume: { check: volume },
  },
  studio_transport: {
    action: { check: oneOf("play", "pause", "seek"), required: true },
    seconds: { check: seconds },
  },
  studio_export: { from: { check: seconds }, to: { check: seconds } },
  studio_batch: {
    operations: {
      check: (value) =>
        Array.isArray(value) &&
        value.length >= 1 &&
        value.length <= 400 &&
        value.every((item) => fits(item, OPERATION)),
      required: true,
    },
  },
};

export function readJob(value: unknown): (StudioCall & { id: string }) | null {
  if (!isRecord(value)) return null;
  const { id, name, arguments: args } = value;
  if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id) || typeof name !== "string") return null;
  return { id, name, arguments: isRecord(args) ? args : {} };
}

/** Swaps the agent's alias for the scene it stands for. Throws on anything else. */
export function resolveCall(call: StudioCall, alias: string, scene: string): StudioCall {
  const fields = Object.hasOwn(STUDIO_TOOLS, call.name) ? STUDIO_TOOLS[call.name] : undefined;
  if (!fields) throw Error("Studio does not share that tool.");
  const { scene: given, ...args } = call.arguments;
  if (given !== alias) throw Error("Use the scene from the user's latest shared shot.");
  if (!fits(args, fields)) throw Error("Those tool arguments are not valid.");
  return { name: call.name, arguments: { ...args, scene } };
}

/** Error text that is safe to show or send. Keeps the advice, drops addresses, paths and IDs. */
export function safeText(
  value: unknown,
  fallback = "Studio could not finish this request.",
): string {
  const text = value instanceof Error ? value.message : typeof value === "string" ? value : "";
  const clean = text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[address]")
    .replace(/\b(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\S*/gi, "[address]")
    .replace(
      /(^|[\s"'(=:,])(?:~|[a-z]:)?[\\/][^\s"')]+(?:[ ]+[^\s"'():]*[\\/][^\s"')]*)*/gi,
      "$1[file]",
    )
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b|\b[0-9a-f]{24,}\b/gi, "[hidden]")
    .replace(/\p{Cc}+/gu, " ")
    .trim()
    .slice(0, 400);
  return clean || fallback;
}

/** Keeps an MCP reply as it is, except that another machine gets a file name in place of a path. */
export function shapeReply(name: string, reply: unknown, remote: boolean): { content: unknown[] } {
  if (!isRecord(reply) || !Array.isArray(reply.content) || !reply.content.length)
    throw Error("Studio sent a reply that could not be read.");
  if (name !== "studio_export" || !remote) return { ...reply, content: reply.content };
  const file = reply.content
    .flatMap((part) => (isRecord(part) && typeof part.text === "string" ? [part.text] : []))
    .map((text) => /([^\\/"]+\.mp4)"/i.exec(text)?.[1])
    .find(Boolean);
  const text = JSON.stringify({
    exported: true,
    ...(file && { file }),
    note: "Studio saved this export on the user's machine. It is not on yours.",
  });
  return { content: [{ type: "text", text }] };
}

export const failure = (message: string, status?: number, code?: string) =>
  Object.assign(new Error(message), { ...(status && { status }), ...(code && { code }) });

const CALL_MS = 80_000;
// The agent stops waiting at 290 seconds.
const EXPORT_MS = 285_000;
const CHECK_MS = 8_000;
const COMPANION = /^http:\/\/127\.0\.0\.1:\d{1,5}\/[a-f0-9]{64}\/$/;

/** The address of the companion on this device, or null when it is not running. */
async function companion(request: typeof fetch, signal: AbortSignal): Promise<string | null> {
  try {
    const info = await request("./studio-connect.json", { cache: "no-store", signal });
    const { url } = (await info.json()) as { url?: unknown };
    return typeof url === "string" && COMPANION.test(url) ? url : null;
  } catch {
    return null;
  }
}

/** Ids only. Project names and paths never leave this module. */
export type LibraryFacts = {
  libraryId: string;
  projects: string[];
  extensions: { ids: string[]; views: string[]; enabled: boolean; agents: boolean }[];
};

const ids = (value: unknown): string[] =>
  Array.isArray(value) ? value.flatMap((item) => (typeof item === "string" ? [item] : [])) : [];

/** Reads which projects and tools the companion on this device has, or null when it is not running. */
export async function readLibrary(
  request: typeof fetch,
  signal?: AbortSignal,
): Promise<LibraryFacts | null> {
  const limit = AbortSignal.timeout(CHECK_MS);
  const both = signal ? AbortSignal.any([signal, limit]) : limit;
  const url = await companion(request, both);
  if (!url) return null;
  try {
    const response = await request(url + "projects", {
      cache: "no-store",
      redirect: "error",
      signal: both,
    });
    const body: unknown = response.ok ? await response.json() : null;
    if (!isRecord(body) || typeof body.libraryId !== "string") return null;
    const list = (value: unknown) => (Array.isArray(value) ? value.filter(isRecord) : []);
    return {
      libraryId: body.libraryId,
      projects: ids(list(body.projects).map((project) => project.id)),
      extensions: list(body.extensions).map((extension) => ({
        ids: ids([extension.id, ...ids(extension.aliases)]),
        views: ids(
          list(isRecord(extension.contributes) ? extension.contributes.views : []).map(
            (view) => view.id,
          ),
        ),
        enabled: extension.enabled === true,
        agents: extension.mcpApproved === true,
      })),
    };
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

/** Whether a thread's tool can open on this device, and whether agents may use it. */
export function toolState(
  library: LibraryFacts | null,
  binding: { libraryId: string; projectId: string; viewId: string },
): { project: "ready" | "missing" | "off" | "offline"; access?: boolean } {
  if (!library) return { project: "offline" };
  if (library.libraryId !== binding.libraryId || !library.projects.includes(binding.projectId))
    return { project: "missing" };
  // The same match as toolThreadState.ts: the view itself, then its extension's id or alias.
  const tool =
    library.extensions.find((extension) => extension.views.includes(binding.viewId)) ??
    library.extensions.find((extension) => extension.ids.includes(binding.viewId));
  if (!tool?.enabled) return { project: "off" };
  return { project: "ready", access: tool.agents };
}

/**
 * Calls the approved Studio tools on this device. The companion checks approval on every call. Its
 * address is read each time, because it changes when the companion restarts.
 */
export async function callStudio(
  request: typeof fetch,
  { name, arguments: args }: StudioCall,
  options: { check?: boolean; signal?: AbortSignal } = {},
): Promise<unknown> {
  const limit = AbortSignal.timeout(
    options.check ? CHECK_MS : name === "studio_export" ? EXPORT_MS : CALL_MS,
  );
  const signal = options.signal ? AbortSignal.any([options.signal, limit]) : limit;
  const url = await companion(request, signal);
  options.signal?.throwIfAborted();
  if (!url) throw failure("Start the Tools companion on this device. Nothing was changed.");
  let response: Response;
  let body: unknown;
  try {
    response = await request(url + "mcp/studio/call", {
      method: "POST",
      cache: "no-store",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, arguments: args }),
      signal,
    });
    body = await response.json();
  } catch {
    options.signal?.throwIfAborted();
    // The request may have arrived, so never suggest that nothing happened.
    throw failure(
      "Studio did not answer. The request may still finish, so check the timeline before repeating an edit.",
    );
  }
  if (response.ok) return body;
  const { error, code } = isRecord(body) ? body : {};
  throw failure(
    safeText(error),
    response.status,
    typeof code === "string" ? code : "REQUEST_FAILED",
  );
}
