import type {
  CatalogEntry,
  ExtensionSummary,
  ExtensionsResponse,
  InstallRequest,
  Library,
  SessionDescriptor,
  UpdateStatus,
} from "./types";

export type ApiError = Error & { status: number; code: string };

export const isApiError = (error: unknown): error is ApiError =>
  error instanceof Error && "status" in error && "code" in error;

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export async function call<T>(
  base: string,
  route: string,
  data?: object,
  method = data ? "POST" : "GET",
): Promise<T> {
  const response = await fetch(base + route, {
    method,
    cache: "no-store",
    redirect: "error",
    ...(data && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    }),
  });
  const body = response.status === 204 ? undefined : await response.json().catch(() => undefined);
  if (response.ok) return body as T;
  const { error, code } = (body ?? {}) as { error?: string; code?: string };
  throw Object.assign(new Error(error || response.statusText || "HTTP " + response.status), {
    status: response.status,
    code: code || "REQUEST_FAILED",
  });
}

export const fetchCapabilities = (base: string) => call<{ protocol: number }>(base, "capabilities");

export const fetchLibrary = (base: string) => call<Library>(base, "projects");

export const fetchExtensions = (base: string) => call<ExtensionsResponse>(base, "extensions");

export const fetchCatalog = (base: string) => call<{ extensions: CatalogEntry[] }>(base, "catalog");

export const fetchUpdates = (base: string) => call<UpdateStatus>(base, "upstream");

export const runUpdate = (base: string, action: "check" | "prepare" | "apply", request: object) =>
  call<UpdateStatus>(base, "upstream/" + action, request);

export const installExtension = (base: string, request: InstallRequest) =>
  call<ExtensionSummary>(base, "extensions/install", request);

const extensionRoute = (id: string) => "extensions/" + encodeURIComponent(id);

export const enableExtension = (
  base: string,
  id: string,
  approval: { digest: string; allowNative: boolean },
) => call<ExtensionSummary>(base, extensionRoute(id) + "/enable", approval);

export const setMcpApproval = (
  base: string,
  id: string,
  approval: { digest: string; approved: boolean },
) => call<ExtensionSummary>(base, extensionRoute(id) + "/mcp", approval);

/** Changes that interrupt running work. `drain` waits up to 30 seconds for that work to finish. */
export type Interruption = "disable" | "reload" | "uninstall";

export const interruptExtension = (
  base: string,
  id: string,
  action: Interruption,
  drain: boolean,
) =>
  action === "uninstall"
    ? call<unknown>(base, extensionRoute(id) + (drain ? "?drain=1" : ""), undefined, "DELETE")
    : call<unknown>(base, `${extensionRoute(id)}/${action}`, { drain });

export const executeCommand = (base: string, request: { command: string; projectId: string }) =>
  call<{ result: unknown }>(base, "commands/execute", request);

const sessionRoute = (sid: string) => "sessions/" + encodeURIComponent(sid);

export const createSession = (
  base: string,
  request: { protocol?: number; extensionId: string; viewId: string; projectId: string },
) => call<SessionDescriptor>(base, "sessions", request);

export const renewSession = (base: string, sid: string) =>
  call<{ expiresAt: number }>(base, sessionRoute(sid) + "/renew", {});

export const revokeSession = (base: string, sid: string) =>
  call<void>(base, sessionRoute(sid), undefined, "DELETE");

export const sessionRpc = (
  base: string,
  sid: string,
  method: string,
  params: Record<string, unknown>,
) => call<{ result: unknown }>(base, sessionRoute(sid) + "/rpc", { method, params });
