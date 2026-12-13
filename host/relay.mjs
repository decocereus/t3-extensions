// A private loopback service for one trusted client: the T3 desktop app, usually on another machine
// through T3's port forwarding. It stores which tool a thread opens, and passes an agent's Studio
// calls to the machine where the scene is open. It never exposes the companion's own address.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { HostError, describe } from "./errors.mjs";
import { readJSON, writePrivate } from "./owner.mjs";

export const ORIGINS = ["t3code://app", "t3code-dev://app"];
const VERSION = 1;
const MAX_REQUEST = 64 * 1024;
const MAX_RESULT = 8 * 1024 * 1024;
const MAX_KEYS = 100;
const MAX_BINDINGS = 5000;
const MAX_ROUTES = 32;
const MAX_ROUTES_PER_THREAD = 8;
const MAX_ENDED = 256;
const MAX_JOBS = 16;

const LIMITS = {
  poll: 15_000,
  lease: 45_000,
  life: 3_600_000,
  // Time for the other machine to pick a call up, and then the total time to answer it.
  pickup: 45_000,
  answer: 90_000,
  // host/mcp.mjs stops waiting after five minutes, so answer the agent before that.
  export: 290_000,
};

const HASH = /^[0-9a-f]{64}$/;
const SCENE = /^[0-9a-f]{32}$/;
const ID = /^[\w.:-]{1,200}$/;

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const matches = (pattern, value) => typeof value === "string" && pattern.test(value);
const digest = (value) => createHash("sha256").update(value).digest();
const invalid = (message = "The request is not valid.") => new HostError(400, message);
const ended = () =>
  new HostError(
    410,
    "Sharing has ended. Use Ask agent in Studio to share this scene again.",
    "SHARE_ENDED",
  );
const failed = (delivered, reason) =>
  delivered
    ? new HostError(
        503,
        `${reason} An edit may already be applied. Check the timeline before trying again.`,
        "RESULT_UNKNOWN",
      )
    : new HostError(503, `${reason} Nothing was changed.`, "RELAY_UNAVAILABLE");

function readBinding(value) {
  if (!isRecord(value)) return null;
  const { libraryId, projectId, viewId } = value;
  return [libraryId, projectId, viewId].every((id) => matches(ID, id))
    ? { libraryId, projectId, viewId }
    : null;
}

// Keeps only the parts of an MCP reply that Studio uses.
function readResult(value) {
  if (!isRecord(value) || !Array.isArray(value.content)) return null;
  const { content, isError } = value;
  if (!content.length || content.length > 16) return null;
  const parts = content.map((part) => {
    if (part?.type === "text" && typeof part.text === "string")
      return { type: "text", text: part.text };
    const image =
      part?.type === "image" &&
      matches(/^image\/(?:jpeg|png|webp)$/, part.mimeType) &&
      matches(/^[A-Za-z0-9+/]+={0,2}$/, part.data);
    return image ? { type: "image", mimeType: part.mimeType, data: part.data } : null;
  });
  if (parts.includes(null)) return null;
  return { content: parts, ...(isError === true && { isError }) };
}

/** Which tool each thread opens, by thread hash. Holds no titles, paths or thread IDs. */
function createBindings(file) {
  let saved;
  function load() {
    if (saved) return saved;
    let data = null;
    if (existsSync(file)) {
      const text = readFileSync(file, "utf8");
      try {
        data = JSON.parse(text);
      } catch {
        // Keep the damaged file, because the next change writes a new one.
        renameSync(file, file + ".damaged");
      }
    }
    const entries = isRecord(data?.bindings) ? Object.entries(data.bindings) : [];
    saved = new Map(
      entries.flatMap(([key, value]) => {
        const binding = HASH.test(key) ? readBinding(value) : null;
        return binding ? [[key, binding]] : [];
      }),
    );
    return saved;
  }
  return {
    lookup(keys) {
      if (!Array.isArray(keys) || keys.length > MAX_KEYS || !keys.every((k) => matches(HASH, k)))
        throw invalid();
      const all = load();
      return Object.fromEntries(keys.flatMap((k) => (all.has(k) ? [[k, all.get(k)]] : [])));
    },
    bind(key, value) {
      const binding = value === null ? null : readBinding(value);
      if (!matches(HASH, key) || (value !== null && !binding)) throw invalid();
      const next = new Map(load());
      if (JSON.stringify(next.get(key) ?? null) === JSON.stringify(binding)) return;
      if (binding) next.set(key, binding);
      else next.delete(key);
      // Never drop another thread's binding to make room.
      if (next.size > MAX_BINDINGS)
        throw new HostError(409, "Remove a tool from another thread first.", "TOO_MANY_BINDINGS");
      writePrivate(file, { version: VERSION, bindings: Object.fromEntries(next) });
      saved = next;
    },
  };
}

/**
 * Scenes shared from other machines. A route lives in memory only. Each call is handed out once,
 * so a lost answer is reported to the agent and never retried.
 */
function createRoutes(approval, limits) {
  const routes = new Map();

  function settle(route, job, error, result) {
    if (!route.jobs.delete(job.id)) return;
    clearTimeout(job.timer);
    if (error) job.reject(error);
    else job.resolve(result);
  }
  function answer(route, error, job = null) {
    const { waiter } = route;
    if (!waiter) return;
    route.waiter = null;
    clearTimeout(waiter.timer);
    if (error) waiter.reject(error);
    else waiter.resolve({ job });
  }
  function end(route, error = ended()) {
    if (route.ended) return;
    route.ended = error;
    clearTimeout(route.timer);
    answer(route, error);
    for (const job of [...route.jobs.values()])
      settle(route, job, failed(job.delivered, "Sharing ended before Studio answered."));
    // Ended scenes are remembered, so they can explain themselves and are never reused.
    const old = [...routes.values()].filter((item) => item.ended);
    for (const item of old.slice(0, Math.max(0, old.length - MAX_ENDED))) routes.delete(item.scene);
  }
  function extend(route, time) {
    route.expires = Math.min(route.created + limits.life, Date.now() + time);
    clearTimeout(route.timer);
    route.timer = setTimeout(() => end(route), Math.max(0, route.expires - Date.now()));
    route.timer.unref();
  }
  function find(scene) {
    const route = routes.get(scene);
    // Timers can run late after this machine sleeps.
    if (route && !route.ended && Date.now() >= route.expires) end(route);
    return route;
  }
  // A share covers only the exact Studio version that was approved when it started.
  function verify(route) {
    let error;
    try {
      if (approval().digest === route.digest) return;
      error = new HostError(410, "Studio changed. Share this scene again.", "SHARE_ENDED");
    } catch (reason) {
      error = reason;
    }
    end(route, error);
    throw error;
  }
  function authenticate({ scene, owner }) {
    if (!matches(SCENE, scene) || !matches(HASH, owner)) throw invalid();
    const route = find(scene);
    // A wrong owner learns nothing about the scene.
    if (!route || !timingSafeEqual(route.owner, digest(owner))) throw ended();
    if (route.ended) throw route.ended;
    return route;
  }
  function deliver(route) {
    const job = [...route.jobs.values()].find((item) => !item.delivered);
    if (!job || !route.waiter) return;
    const { res } = route.waiter;
    const left = Math.max(0, job.deadline - Date.now());
    job.delivered = true;
    clearTimeout(job.timer);
    job.timer = setTimeout(
      () => settle(route, job, failed(true, "Studio on the other machine did not answer in time.")),
      left,
    );
    // A client that works on one call at a time cannot poll until it has answered.
    extend(route, Math.max(limits.lease, left));
    res.once("close", () => {
      if (!res.writableFinished)
        settle(route, job, failed(true, "The connection to the other machine was lost."));
    });
    answer(route, null, { id: job.id, name: job.name, arguments: job.arguments });
  }

  return {
    register({ key, scene, owner }) {
      if (!matches(HASH, key) || !matches(SCENE, scene) || !matches(HASH, owner)) throw invalid();
      const current = approval();
      const known = find(scene);
      if (known) {
        const same = timingSafeEqual(known.owner, digest(owner)) && known.key === key;
        if (!same) throw new HostError(409, "Share this scene again.", "SCENE_TAKEN");
        if (known.ended) throw known.ended;
        verify(known);
        // Never cut short the time a delivered call still has.
        return extend(known, Math.max(limits.lease, known.expires - Date.now()));
      }
      const live = [...routes.values()].filter((route) => !route.ended);
      if (
        live.length >= MAX_ROUTES ||
        live.filter((route) => route.key === key).length >= MAX_ROUTES_PER_THREAD
      )
        throw new HostError(409, "Stop sharing another scene first.", "TOO_MANY_SHARES");
      const route = {
        key,
        scene,
        owner: digest(owner),
        digest: current.digest,
        created: Date.now(),
        jobs: new Map(),
        waiter: null,
        ended: null,
      };
      routes.set(scene, route);
      extend(route, limits.lease);
    },
    poll(body, res) {
      const route = authenticate(body);
      verify(route);
      extend(route, limits.lease);
      // A client that reconnects replaces its old poll, which may still look open here.
      answer(route, new HostError(409, "Another request is waiting.", "POLL_REPLACED"));
      return new Promise((resolve, reject) => {
        const waiter = { res, resolve, reject };
        route.waiter = waiter;
        const stop = () => route.waiter === waiter && answer(route, null);
        waiter.timer = setTimeout(stop, limits.poll);
        res.once("close", stop);
        if (res.destroyed) stop();
        else deliver(route);
      });
    },
    finish(body) {
      const route = authenticate(body);
      verify(route);
      const { id, result, error } = body;
      const job = typeof id === "string" ? route.jobs.get(id) : undefined;
      if (!job?.delivered)
        throw new HostError(410, "The agent is no longer waiting for this call.", "JOB_EXPIRED");
      if ((result === undefined) === (error === undefined)) throw invalid();
      if (error === undefined) {
        const content = readResult(result);
        if (!content) throw invalid("The tool reply is not valid.");
        settle(route, job, null, content);
      } else {
        if (typeof error !== "string") throw invalid();
        const message = error
          .replace(/\p{Cc}+/gu, " ")
          .trim()
          .slice(0, 500);
        settle(
          route,
          job,
          new HostError(400, message || "Studio refused this call.", "TOOL_FAILED"),
        );
      }
      const open = [...route.jobs.values()].filter((item) => item.delivered);
      extend(route, Math.max(limits.lease, ...open.map((item) => item.deadline - Date.now())));
    },
    revoke(body) {
      end(authenticate(body));
    },
    // Returns undefined when this machine never had the scene, so local scenes keep working.
    submit(name, args, signal) {
      const route = matches(SCENE, args.scene) ? find(args.scene) : undefined;
      if (!route) return undefined;
      if (route.ended) throw ended();
      verify(route);
      if (route.jobs.size >= MAX_JOBS) throw failed(false, "Studio on the other machine is busy.");
      return new Promise((resolve, reject) => {
        const limit = name === "studio_export" ? limits.export : limits.answer;
        const job = { id: randomUUID(), name, arguments: args, delivered: false, resolve, reject };
        job.deadline = Date.now() + limit;
        job.timer = setTimeout(
          () => settle(route, job, failed(false, "Studio on the other machine did not respond.")),
          Math.min(limits.pickup, limit),
        );
        route.jobs.set(job.id, job);
        // Do not start work for an agent that has stopped waiting.
        const cancel = () =>
          !job.delivered && settle(route, job, failed(false, "The agent stopped waiting."));
        if (signal?.aborted) return cancel();
        signal?.addEventListener("abort", cancel, { once: true });
        deliver(route);
      });
    },
    // Ends shares as soon as Studio is disabled, changed or loses its approval.
    recheck() {
      for (const route of routes.values())
        if (!route.ended)
          try {
            verify(route);
          } catch {
            continue;
          }
    },
    close() {
      for (const route of routes.values()) end(route);
      routes.clear();
    },
  };
}

/**
 * `approval` returns the approved Studio version as `{digest}`, or throws. `read` parses a JSON
 * request body up to a size. Nothing listens until `start()`.
 */
export function createRelay({ storeDir, approval, read, limits = {} }) {
  const token = randomBytes(32).toString("hex");
  const expected = digest(token);
  const file = join(storeDir, "bridge.json");
  const bindings = createBindings(join(storeDir, "thread-tools.json"));
  const routes = createRoutes(approval, { ...LIMITS, ...limits });
  let starting;
  let closed = false;

  const actions = {
    lookup: ({ keys }) => ({ bindings: bindings.lookup(keys) }),
    bind: ({ key, binding }) => void bindings.bind(key, binding),
    register: routes.register,
    poll: routes.poll,
    finish: routes.finish,
    revoke: routes.revoke,
  };

  async function dispatch(req, res) {
    const [, version, secret, action, ...rest] = req.url.split("/");
    if (version !== "v" + VERSION || !timingSafeEqual(digest(secret ?? ""), expected))
      throw new HostError(403, "Denied.");
    if (rest.length || !Object.hasOwn(actions, action)) throw new HostError(404, "Not found.");
    if (req.method !== "POST") throw new HostError(405, "Method not allowed.");
    const body = await read(req, action === "finish" ? MAX_RESULT : MAX_REQUEST);
    if (closed) throw new HostError(503, "The companion is stopping.");
    return (await actions[action](body, res)) ?? { ok: true };
  }

  const server = createServer(async (req, res) => {
    const reply = (status, body) => {
      if (res.destroyed) return;
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    };
    const refuse = (error) => {
      // Only messages written for this service leave it. Others can contain a path.
      const known = error instanceof HostError;
      const { status, ...body } = describe(
        known ? error : new HostError(500, "The request failed."),
      );
      reply(status, body);
      req.resume();
    };
    const { origin, host } = req.headers;
    // A forwarded request keeps the port of the machine it came from.
    if (!/^(?:127\.0\.0\.1|localhost):\d{1,5}$/.test(host ?? ""))
      return refuse(new HostError(403, "Denied."));
    // The packaged desktop client strips the Origin header on loopback requests.
    if (origin !== undefined && !ORIGINS.includes(origin))
      return refuse(new HostError(403, "Denied."));
    res.setHeader("Access-Control-Allow-Origin", origin ?? ORIGINS[0]);
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "content-type");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.method === "OPTIONS") return res.writeHead(204).end();
    try {
      reply(200, await dispatch(req, res));
    } catch (error) {
      refuse(error);
    }
  });
  server.maxConnections = 128;
  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;

  const address = () => ({ version: VERSION, port: server.address().port, token });

  return {
    async start() {
      // This companion owns the store, so an existing file is from one that crashed.
      rmSync(file, { force: true });
      if (closed) return;
      server.listen(0, "127.0.0.1");
      starting = once(server, "listening");
      await starting;
      if (!closed) writePrivate(file, address());
    },
    /** Identifies this machine to the trusted host page. Never pass it to an extension. */
    capability: () => (server.listening && !closed ? address() : undefined),
    submit: routes.submit,
    recheck: routes.recheck,
    async close() {
      if (closed) return;
      closed = true;
      routes.close();
      await starting?.catch(() => {});
      if (readJSON(file)?.token === token) rmSync(file, { force: true });
      if (!server.listening) return;
      const done = once(server, "close");
      server.close();
      server.closeAllConnections();
      await done;
    },
  };
}
