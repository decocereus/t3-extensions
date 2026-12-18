import { randomBytes, randomUUID } from "node:crypto";
import { basename } from "node:path";
import { HostError, describe } from "./errors.mjs";
import {
  isResource,
  contentPolicy,
  mediaType,
  serveAsset,
  uploadGrant,
  uploadLimit,
} from "./resources.mjs";

const LIFETIME = 600000;
const GRANT_LIFETIME = 60000;
const MAX_CALLS = 32;
const MAX_GRANTS = 64;
const MAX_REPLY = 12 * 1024 * 1024;
const MAX_KEY = 128;
const MAX_VALUE = 16 * 1024;
const MAX_STORAGE = 256 * 1024;
const origins = [undefined, "null", "t3code://app", "t3code-dev://app"];
const random = () => randomBytes(32).toString("base64url");
const expired = () => new HostError(403, "This view has expired.", "SESSION_EXPIRED");

// `agent` is reachable only through the approved MCP route. Streams use resource and upload URLs.
export function jsonRoute(route) {
  if (
    typeof route !== "string" ||
    !route ||
    route.length > 2048 ||
    /[\\?#\x00-\x20\x7f]/.test(route) ||
    route.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new HostError(400, "Invalid extension route.");
  if (/%(?:2e|2f|5c|00)/i.test(route) || /%/.test(route.split("/")[0]))
    throw new HostError(400, "Invalid extension route.");
  if (route.split("/")[0] === "agent")
    throw new HostError(403, "Agent tools are not available to views.");
  if (
    ["media", "timeline-image", "video", "import", "frame", "upload"].includes(route.split("/")[0])
  )
    throw new HostError(400, "Use a resource or upload URL for this route.");
  return route;
}

export function createSessions({
  library,
  runtime,
  store,
  origin,
  blocked = () => false,
  lifetime = LIFETIME,
  grantLifetime = GRANT_LIFETIME,
}) {
  const bySid = new Map();
  const byToken = new Map();

  function revoke(session) {
    if (!bySid.delete(session.sid)) return;
    byToken.delete(session.token);
    session.grants.clear();
    session.controller.abort();
    // A view that closes also gives up any scene it shared with an agent.
    void runtime.disposeView(session.extensionId, session.projectId, session.sid).catch(() => {});
  }
  function current(session) {
    if (!session) return null;
    let valid = session.expiresAt > Date.now();
    valid &&= !session.native || runtime.generation(session.extensionId) === session.generation;
    if (valid && session.revision !== store.revision()) {
      const extension = installed(session.extensionId);
      valid = !!extension?.enabled && extension.digest === session.digest;
      session.revision = store.revision();
    }
    if (!valid) revoke(session);
    return valid ? session : null;
  }
  function installed(id) {
    try {
      return store.resolve(id);
    } catch {
      return null;
    }
  }
  function find(sid) {
    const session = current(bySid.get(sid));
    if (!session) throw new HostError(404, "This view is closed.", "SESSION_NOT_FOUND");
    return session;
  }
  const sweep = setInterval(() => {
    for (const session of [...bySid.values()]) current(session);
  }, 30000);
  sweep.unref();

  function allow(session, permission) {
    if (!session.permissions.includes(permission))
      throw new HostError(403, `This extension does not have the ${permission} permission.`);
  }
  function stored(session) {
    return store.readStorage(session.extensionId, library.id, session.projectId) ?? {};
  }
  const unlocked = () => {
    if (blocked())
      throw new HostError(409, "Update in progress. Try again after reload.", "UPDATE_IN_PROGRESS");
  };

  const methods = {
    async rpc(session, { method, route, data }) {
      if (!["GET", "POST"].includes(method)) throw new HostError(400, "Use GET or POST.");
      if (method === "POST") unlocked();
      jsonRoute(route);
      allow(session, method === "GET" ? "project.read" : "project.write");
      if (data !== undefined && (!data || typeof data !== "object" || Array.isArray(data)))
        throw new HostError(400, "Request data must be an object.");
      const { extensionId, projectId, sid } = session;
      return runtime.rpc(extensionId, {
        projectId,
        method,
        route,
        data,
        viewInstanceId: sid,
      });
    },
    async "commands.execute"(session, { command, args = {} }) {
      unlocked();
      const owner = store
        .list()
        .find((item) => item.enabled && item.contributes.commands?.some((c) => c.id === command));
      if (!owner) throw new HostError(404, "This command is not available.");
      if (owner.id !== session.extensionId) allow(session, "commands.execute:" + command);
      if (!args || typeof args !== "object" || Array.isArray(args))
        throw new HostError(400, "Command arguments must be an object.");
      return runtime.execute(owner.id, { command, projectId: session.projectId, args });
    },
    async "storage.get"(session, { key }) {
      allow(session, "storage");
      const values = stored(session);
      return Object.hasOwn(values, key) ? values[key] : null;
    },
    async "storage.set"(session, { key, value }) {
      allow(session, "storage");
      if (typeof key !== "string" || !key || key.length > MAX_KEY)
        throw new HostError(400, "Storage keys are limited to 128 characters.");
      if (value !== null && typeof value !== "string")
        throw new HostError(400, "Storage values must be text.");
      if (value !== null && Buffer.byteLength(value) > MAX_VALUE)
        throw new HostError(413, "Storage values are limited to 16 KiB.");
      const next = { ...stored(session), [key]: value };
      const size = Object.entries(next).reduce(
        (sum, [name, text]) =>
          text === null ? sum : sum + Buffer.byteLength(name) + Buffer.byteLength(text),
        0,
      );
      if (size > MAX_STORAGE) throw new HostError(413, "This extension's storage is full.");
      await store.writeStorage(session.extensionId, library.id, session.projectId, key, value);
      return null;
    },
    async "resource.url"(session, { route }) {
      allow(session, "resource.read");
      if (!isResource(route)) throw new HostError(400, "Invalid resource route.");
      return session.base + "resource/" + route;
    },
    async "resource.uploadUrl"(session, params) {
      allow(session, "resource.upload");
      const grant = { ...uploadGrant(params), expiresAt: Date.now() + grantLifetime };
      for (const [key, item] of session.grants)
        if (item.expiresAt <= Date.now()) session.grants.delete(key);
      if (session.grants.size >= MAX_GRANTS)
        throw new HostError(409, "Too many uploads are waiting to start.");
      const token = random();
      session.grants.set(token, grant);
      return { url: session.base + "upload/" + token, expiresAt: grant.expiresAt };
    },
  };

  async function serveUpload(session, token, req, res) {
    const grant = session.grants.get(token);
    session.grants.delete(token);
    if (!grant || grant.expiresAt <= Date.now())
      throw new HostError(403, "This upload URL has expired or was already used.", "GRANT_EXPIRED");
    unlocked();
    if (mediaType(req.headers["content-type"]) !== grant.contentType)
      throw new HostError(400, "The file type changed after the upload was approved.");
    const length = req.headers["content-length"];
    if (length !== undefined && Number(length) !== grant.size)
      throw new HostError(Number(length) > grant.size ? 413 : 400, "The file size changed.");
    await runtime.stream(session.extensionId, {
      projectId: session.projectId,
      route: grant.route,
      method: "POST",
      upload: {
        source: req,
        size: grant.size,
        limit: uploadLimit(grant.route),
        contentType: grant.contentType,
      },
      res,
      signal: session.controller.signal,
    });
  }

  async function route(req, res) {
    const [, , token, kind, ...parts] = req.url.split("?")[0].split("/");
    const session = current(byToken.get(token));
    // Nothing about this route is readable across origins until its token is valid.
    if (!session || !origins.includes(req.headers.origin)) throw expired();
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
      return res.writeHead(204).end();
    }
    const reading = ["GET", "HEAD"].includes(req.method);
    const { signal } = session.controller;
    if (kind === "web" && reading) {
      res.setHeader("Content-Security-Policy", contentPolicy(origin(), session.token));
      return serveAsset({ dir: session.dir, entry: session.entry, parts, req, res, signal });
    }
    if (kind === "resource" && reading) {
      const path = parts.join("/");
      if (!isResource(path)) throw new HostError(404, "Not found.");
      allow(session, "resource.read");
      res.setHeader("Cache-Control", "private, max-age=3600");
      return runtime.stream(session.extensionId, {
        projectId: session.projectId,
        route: path,
        method: req.method,
        range: req.headers.range,
        res,
        signal,
      });
    }
    if (kind === "upload" && req.method === "POST" && parts.length === 1)
      return serveUpload(session, parts[0], req, res);
    if (["web", "resource", "upload"].includes(kind))
      throw new HostError(405, "Method not allowed.");
    throw new HostError(404, "Not found.");
  }

  return {
    async create({ extensionId, viewId, projectId } = {}) {
      const extension = installed(extensionId);
      if (!extension?.enabled) throw new HostError(404, "This extension is not enabled.");
      const view = extension.contributes.views?.find((item) => item.id === viewId);
      if (!view) throw new HostError(404, "This extension does not have that view.");
      if (!library.entries().some((item) => item.id === projectId))
        throw new HostError(404, "Choose an existing project.");
      const native = !!extension.main;
      if (native) await runtime.openProject(extension.id, projectId);
      const token = random();
      const session = {
        sid: randomUUID(),
        token,
        base: `${origin()}/s/${token}/`,
        extensionId: extension.id,
        digest: extension.digest,
        dir: extension.dir,
        entry: extension.web.entry,
        permissions: extension.permissions,
        revision: -1,
        projectId,
        viewId,
        native,
        generation: native ? runtime.generation(extension.id) : 0,
        expiresAt: Date.now() + lifetime,
        calls: 0,
        grants: new Map(),
        controller: new AbortController(),
      };
      bySid.set(session.sid, session);
      byToken.set(token, session);
      // The extension may have been disabled while its worker was starting.
      find(session.sid);
      const nonce = random();
      return {
        sid: session.sid,
        entryUrl: `${session.base}web/${basename(session.entry)}#nonce=${nonce}`,
        resourceBase: session.base + "resource/",
        nonce,
        expiresAt: session.expiresAt,
        viewInstanceId: session.sid,
        storage: session.permissions.includes("storage") ? stored(session) : {},
      };
    },
    renew(sid) {
      const session = find(sid);
      session.expiresAt = Date.now() + lifetime;
      return { expiresAt: session.expiresAt };
    },
    remove(sid) {
      revoke(find(sid));
    },
    async rpc(sid, { method, params = {} } = {}) {
      const result = await this._runRpc(sid, { method, params });
      if (method === "rpc" && Buffer.byteLength(JSON.stringify(result)) > MAX_REPLY)
        throw new HostError(413, "This reply is too large.");
      return result;
    },
    async rpcJson(sid, { method, params = {} } = {}) {
      const result = await this._runRpc(sid, { method, params });
      const json = JSON.stringify(result);
      if (method === "rpc" && Buffer.byteLength(json) > MAX_REPLY)
        throw new HostError(413, "This reply is too large.");
      return `{"result":${json}}`;
    },
    async _runRpc(sid, { method, params = {} } = {}) {
      const session = find(sid);
      if (!Object.hasOwn(methods, method)) throw new HostError(404, "Unknown method.");
      if (!params || typeof params !== "object" || Array.isArray(params))
        throw new HostError(400, "Parameters must be an object.");
      if (session.calls >= MAX_CALLS)
        throw new HostError(409, "Too many requests are running in this view.", "TOO_MANY_CALLS");
      session.calls++;
      try {
        return (await methods[method](session, params)) ?? null;
      } finally {
        session.calls--;
      }
    },
    async handle(req, res) {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Content-Type-Options", "nosniff");
      try {
        await route(req, res);
      } catch (error) {
        if (res.headersSent) return res.destroy();
        res.setHeader("Cache-Control", "no-store");
        const { status, ...body } = describe(error);
        res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
        // Discard an unread upload, so the view sees this reply and not a broken connection.
        req.resume();
      }
    },
    // Takes an extension ID, or nothing to revoke every view.
    revoke(id) {
      for (const session of [...bySid.values()])
        if (id === undefined || session.extensionId === id) revoke(session);
    },
    close() {
      clearInterval(sweep);
      for (const session of [...bySid.values()]) revoke(session);
    },
  };
}
