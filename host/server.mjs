import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { parseArgs } from "node:util";
import {
  confirmSwitch,
  recordFailure,
  restoreRelease,
  resumeSwitch,
  switching,
  withLock,
} from "../scripts/companion.mjs";
import { applyRelease } from "../scripts/upstream.mjs";
import { listCatalog } from "./catalog.mjs";
import { createDiscovery } from "./discovery.mjs";
import { HostError, describe } from "./errors.mjs";
import { activatePending } from "./frontend.mjs";
import { createLifecycle } from "./lifecycle.mjs";
import { claimStore, readJSON, writePrivate } from "./owner.mjs";
import { libraryAt } from "./projects.mjs";
import { HOST_VERSION, readTools, root as repository, supportsHost } from "./registry.mjs";
import { ORIGINS, createRelay } from "./relay.mjs";
import { MAX_UPLOAD, isResource, mediaType, uploadLimit } from "./resources.mjs";
import { createSessions, jsonRoute } from "./sessions.mjs";
import { createStore, defaultStoreDir } from "./store.mjs";
import { createSupervisor } from "./supervisor.mjs";
import { createTestRuntime } from "./test-adapter.mjs";
import { updates } from "./updates.mjs";

const PROTOCOL = 2;
const MAX_JSON = 250000;
const notFound = () => new HostError(404, "Not found.");
const wrongMethod = () => new HostError(405, "Method not allowed.");

export async function readBody(req, limit = MAX_JSON) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new HostError(413, "Request too large.");
    chunks.push(chunk);
  }
  let data;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new HostError(400, "The request is not valid JSON.");
  }
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new HostError(400, "The request must be a JSON object.");
  return data;
}

// Listing and calling repeat the same checks, so disabling or changing a package takes effect now.
function approvedTools(store, id) {
  const extension = store.resolve(id);
  if (!extension.enabled || !extension.contributes.mcp) throw notFound();
  if (!extension.permissions.includes("mcp") || !extension.mcpApproved)
    throw new HostError(403, `Approve MCP access for ${extension.name} first.`, "MCP_NOT_APPROVED");
  return {
    id: extension.id,
    digest: extension.digest,
    tools: readTools(extension.dir, extension),
  };
}
// What Studio and its worker say about a scene they do not have.
const unknownScene = [
  "Use Ask agent in Studio to share this scene again.",
  "Open the extension and share a scene again.",
];
const sceneMissing = () =>
  new HostError(
    404,
    "This scene is not open on this machine. It may be open on another device, or sharing may have ended. Use Ask agent in Studio to share this scene again.",
    "SCENE_NOT_SHARED",
  );
async function callTool({ store, runtime, relay }, id, { name, arguments: args = {} }, signal) {
  const approved = approvedTools(store, id);
  if (!approved.tools.some((tool) => tool.name === name))
    throw new HostError(404, "This extension does not declare that tool.", "UNKNOWN_TOOL");
  if (!args || typeof args !== "object" || Array.isArray(args))
    throw new HostError(400, "Tool arguments must be an object.");
  if (approved.id !== "studio") return runtime.agent(approved.id, { name, arguments: args });
  const relayed = relay.submit(name, args, signal);
  if (relayed) return relayed;
  return runtime.agent(approved.id, { name, arguments: args }).catch((error) => {
    throw unknownScene.includes(error.message) ? sceneMissing() : error;
  });
}
// Aborts when the agent disconnects before it has a reply.
function abandoned(res) {
  const controller = new AbortController();
  if (res.destroyed) controller.abort();
  else res.once("close", () => controller.abort());
  return controller.signal;
}
// The relay's client takes 403 to mean an old token, so a missing approval is a conflict there.
function studioApproval(store) {
  try {
    return approvedTools(store, "studio");
  } catch (error) {
    if (error.code === "MCP_NOT_APPROVED") throw new HostError(409, error.message, error.code);
    throw new HostError(409, "Enable Studio on the agent's machine first.", "STUDIO_UNAVAILABLE");
  }
}
function toolContent(result) {
  if (Array.isArray(result?.content)) return result;
  return {
    content: [
      result?.image
        ? { type: "image", mimeType: "image/jpeg", data: result.image }
        : { type: "text", text: JSON.stringify(result) },
    ],
  };
}

// Routes for extensions, sessions, commands and MCP. Tests with injected plugins do not have these.
function createRuntime({ library, root, storeDir, enabled, origin, updating }) {
  const release = claimStore(storeDir);
  try {
    const store = createStore({ root, storeDir, enabled });
    const runtime = createSupervisor({ library, store });
    const lifecycle = createLifecycle({ store, runtime });
    const sessions = createSessions({ library, runtime, store, origin, blocked: updating });
    runtime.onRevoke(sessions.revoke);
    const relay = createRelay({ storeDir, approval: () => studioApproval(store), read: readBody });
    return { store, runtime, lifecycle, sessions, relay, release };
  } catch (error) {
    release();
    throw error;
  }
}

async function extensionRoute({ lifecycle, store }, { method, parts, query, read, reply }) {
  const [id, action] = parts.map(decodeURIComponent);
  if (!parts.length) {
    if (method !== "GET") throw wrongMethod();
    return reply({ revision: store.revision(), extensions: await lifecycle.list() });
  }
  if (parts.length === 1 && method === "DELETE")
    return reply(await lifecycle.uninstall({ id, drain: query.get("drain") === "1" }));
  if (method !== "POST") throw wrongMethod();
  if (parts.length === 1 && id === "install") {
    const { source, path, id: wanted, version } = await read();
    return reply(await lifecycle.install({ source, path, id: wanted, version }), 201);
  }
  if (parts.length !== 2) throw notFound();
  const { allowNative, digest, drain, approved } = await read();
  if (action === "enable") return reply(await lifecycle.enable({ id, allowNative, digest }));
  if (action === "disable") return reply(await lifecycle.disable({ id, drain }));
  if (action === "reload") return reply(await lifecycle.reload({ id, drain }));
  if (action === "mcp") return reply(await lifecycle.approveMcp({ id, approved, digest }));
  throw notFound();
}

async function sessionRoute({ sessions }, { method, parts, read, reply, res }) {
  const [sid, action] = parts;
  if (!sid) {
    if (method !== "POST") throw wrongMethod();
    const body = await read();
    if (body.protocol !== undefined && body.protocol !== PROTOCOL)
      throw new HostError(426, "Update Tools to open this view.");
    return reply(await sessions.create(body), 201);
  }
  if (method === "DELETE" && parts.length === 1) {
    sessions.remove(sid);
    return res.writeHead(204).end();
  }
  if (method !== "POST") throw wrongMethod();
  if (parts.length === 2 && action === "renew") return reply(sessions.renew(sid));
  if (parts.length === 2 && action === "rpc") {
    const json = await sessions.rpcJson(sid, await read());
    return res.writeHead(200, { "Content-Type": "application/json" }).end(json);
  }
  throw notFound();
}

async function mcpRoute(services, { method, parts, read, reply, res }) {
  const [id, action] = parts.map(decodeURIComponent);
  if (parts.length !== 2) throw notFound();
  if (action === "tools" && method === "GET")
    return reply({ tools: approvedTools(services.store, id).tools });
  if (action === "call" && method === "POST")
    return reply(toolContent(await callTool(services, id, await read(), abandoned(res))));
  throw notFound();
}

// The project-scoped routes that predate sessions.
async function projectRoute(services, { id, projectId, parts, req, res, read, reply }) {
  const { runtime } = services;
  const route = parts.join("/");
  if (["GET", "HEAD"].includes(req.method) && isResource(route))
    return runtime.stream(id, {
      projectId,
      route,
      method: req.method,
      range: req.headers.range,
      res,
    });
  if (!["GET", "POST"].includes(req.method)) throw wrongMethod();
  if (req.method === "POST" && route === "agent") {
    const { tool, ...args } = await read();
    const call = { name: tool, arguments: args };
    return reply(await callTool(services, id, call, abandoned(res)));
  }
  const limit = req.method === "POST" ? uploadLimit(route) : null;
  if (limit !== null) {
    const length = req.headers["content-length"];
    const size = length === undefined ? undefined : Number(length);
    if (size > limit) throw new HostError(413, "This file is too large.");
    const contentType = mediaType(req.headers["content-type"]);
    const upload = { source: req, size, limit: Math.min(limit, MAX_UPLOAD), contentType };
    return runtime.stream(id, { projectId, route, method: "POST", upload, res });
  }
  const data = req.method === "POST" ? await read() : undefined;
  reply(await runtime.rpc(id, { projectId, method: req.method, route: jsonRoute(route), data }));
}

/**
 * Starts the companion. Passing a Map of injected plugins runs them in this process for tests.
 * Anything else, including an array of built-in IDs to seed a new store, uses supervised workers.
 */
export function start(root, connection, generationCli, enabled, updater = null, options = {}) {
  process.umask(0o077);
  const injected = enabled instanceof Map;
  if (generationCli && !injected) throw Error("A provider can only be injected with test plugins.");
  const library = libraryAt(root);
  const storeDir = NodePath.resolve(options.storeDir ?? defaultStoreDir());
  const secret = randomBytes(32).toString("hex");
  const digest = (value) => createHash("sha256").update(value).digest();
  const expected = digest(secret);
  const origin = () => "http://127.0.0.1:" + server.address().port;
  const updating = () => updater?.applying() === true;
  const services = injected
    ? null
    : createRuntime({
        library,
        root: options.root ?? repository,
        storeDir,
        enabled,
        origin,
        updating,
      });
  const runtime = injected
    ? createTestRuntime({ library, plugins: enabled, generationCli })
    : services.runtime;
  const list = async () => (injected ? runtime.list() : services.lifecycle.list());
  const revision = () => (injected ? runtime.revision() : services.store.revision());
  const discovery =
    services && options.discovery
      ? createDiscovery({ ...options.discovery, extensions: () => services.store.list() })
      : null;
  let closing;

  const busyUpdate = (text = "Wait for media jobs to finish.") =>
    new HostError(409, text, "EXTENSION_BUSY");
  // A new companion replaces the built-in tools, so the rules for changing an extension apply.
  async function checkRestart({ hostVersion }) {
    if (await runtime.anyBusy()) throw busyUpdate();
    for (const { id, name, enabled, source } of services?.store.list() ?? []) {
      if (!enabled) continue;
      if ((await runtime.pendingJobs(id)).some((job) => job.blocksLifecycle))
        throw busyUpdate(`${name} has unfinished work. Finish or resolve it, then try again.`);
      const { t3Host } = services.store.resolve(id).engines;
      if (source === "installed" && hostVersion && !supportsHost(t3Host, hostVersion))
        throw new HostError(
          409,
          `${name} does not support the new Tools release. Update or disable it first.`,
          "INCOMPATIBLE_HOST",
        );
    }
  }
  async function updateRoute({ method, parts, read, reply, res }) {
    const processing = await runtime.anyBusy();
    const [action] = parts;
    const state = () => ({
      ...updater.snapshot(),
      processing,
      ...(discovery && { updates: discovery.snapshot() }),
    });
    if (method === "GET" && !action) return reply(state());
    if (method !== "POST" || parts.length !== 1) throw wrongMethod();
    const { version, current, build } = await read();
    if (action === "check") {
      await discovery?.check();
      return reply(state());
    }
    if (["apply", "stage", "rollback"].includes(action) && processing) throw busyUpdate();
    updater.begin(action, version, current, build);
    if (updater.restarting()) {
      // Changes are refused from here on, so look once more for work that had already started.
      try {
        await checkRestart(updater.snapshot());
      } catch (error) {
        updater.cancel();
        throw error;
      }
      res.once("close", updater.commit);
    }
    return reply(state(), 202);
  }

  async function legacyId() {
    if (injected) return runtime.legacy;
    const found = services.store.list().find((item) => item.enabled && item.id === "studio");
    return found?.id;
  }

  async function dispatch(req, res, reply) {
    const [path, search] = req.url.split("?");
    const [, token, ...parts] = path.split("/");
    if (!timingSafeEqual(digest(token ?? ""), expected)) throw new HostError(403, "Denied.");
    const { method } = req;
    const read = () => readBody(req);
    const [area, ...rest] = parts;
    const context = { method, parts: rest, query: new URLSearchParams(search), read, reply, res };
    if (area === "health" && !rest.length)
      return reply({ path: root, processing: await runtime.anyBusy() });
    if (area === "upstream" && updater) return updateRoute(context);
    if (area === "capabilities" && method === "GET") {
      const features = injected ? [] : ["sessions", "extensions", "commands", "mcp"];
      return reply({
        protocol: PROTOCOL,
        hostVersion: HOST_VERSION,
        revision: revision(),
        features,
        ...(services?.relay.capability() && { relay: services.relay.capability() }),
      });
    }
    if (area === "projects" && !rest.length) {
      if (method === "POST") return reply(library.createProject(await read()), 201);
      if (method !== "GET") throw wrongMethod();
      const extensions = await list();
      return reply({
        protocol: PROTOCOL,
        revision: revision(),
        libraryId: library.id,
        projects: library.entries(),
        plugins: extensions.filter((item) => item.enabled).map((item) => item.id),
        extensions,
      });
    }
    // Session calls decide for themselves, because reads also arrive as POST requests.
    if (method !== "GET" && method !== "HEAD" && area !== "sessions" && updating())
      throw new HostError(409, "Update in progress. Try again after reload.", "UPDATE_IN_PROGRESS");
    if (services) {
      if (area === "extensions")
        return extensionRoute(services, context).finally(() => services.relay.recheck());
      if (area === "sessions") return sessionRoute(services, context);
      if (area === "mcp") return mcpRoute(services, context);
      if (area === "catalog" && method === "GET") {
        const entries = await listCatalog();
        const supported = ({ engines }) => supportsHost(engines.t3Host);
        return reply({ extensions: entries.map((e) => ({ ...e, supported: supported(e) })) });
      }
      if (area === "commands" && rest.join("/") === "execute" && method === "POST") {
        const { command, projectId = "default", args = {} } = await read();
        if (!library.entries().some((item) => item.id === projectId))
          throw new HostError(404, "Choose an existing project.");
        return reply({ result: await services.lifecycle.execute({ command, projectId, args }) });
      }
    }
    const projectId = area === "project" ? parts.splice(0, 2)[1] : "default";
    const named = parts[0] === "plugins" ? parts.splice(0, 2)[1] : await legacyId();
    const request = { id: named, projectId, parts, req, res, read, reply };
    if (injected) {
      if (!runtime.enabled(named)) throw notFound();
      return runtime.handle(request);
    }
    const extension = named && services.store.get(named);
    if (!extension?.enabled) throw notFound();
    return projectRoute(services, { ...request, id: extension.id });
  }

  const server = NodeHttp.createServer(async (req, res) => {
    const reply = (data, status = 200) =>
      res
        .writeHead(status, { "Content-Type": "application/json" })
        .end(JSON.stringify(data ?? null));
    const refuse = (error) => {
      const { status, ...body } = describe(error, [secret]);
      reply(body, status);
      // Discard an unread upload, so the client sees this reply and not a broken connection.
      req.resume();
    };
    const { origin: from, host } = req.headers;
    if (host !== "127.0.0.1:" + server.address()?.port)
      return refuse(new HostError(403, "Denied."));
    if (closing) return refuse(new HostError(503, "The companion is stopping."));
    if (services && req.url.startsWith("/s/")) return services.sessions.handle(req, res);
    if (from !== undefined && !ORIGINS.includes(from)) return refuse(new HostError(403, "Denied."));
    // The packaged desktop client strips the Origin header on loopback requests.
    res.setHeader("Access-Control-Allow-Origin", from ?? ORIGINS[0]);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "content-type,range");
    if (req.method === "OPTIONS") return res.writeHead(204).end();
    try {
      await dispatch(req, res, reply);
    } catch (error) {
      if (res.headersSent) res.destroy();
      else refuse(error);
    }
  });

  const files = injected ? [connection] : [connection, NodePath.join(storeDir, "connection.json")];
  const address = () => ({ url: `${origin()}/${secret}/` });
  function publish() {
    if (closing) return;
    for (const file of files) writePrivate(file, address());
    console.log(
      "T3 Extensions is ready.\nProject: " +
        root +
        "\nCustom frontend: " +
        NodePath.resolve(connection, ".."),
    );
    options.onReady?.();
    discovery?.start();
  }
  async function shutdown() {
    const url = server.listening ? address().url : null;
    for (const file of files)
      if (url && readJSON(file)?.url === url) NodeFS.rmSync(file, { force: true });
    discovery?.stop();
    services?.sessions.close();
    await services?.relay.close();
    await runtime.close();
    services?.release();
  }
  // Workers stop before the server reports that it has closed, so a restart can claim the store.
  const close = server.close.bind(server);
  server.close = (callback) => {
    if (closing) {
      if (callback) server.once("close", callback);
      return server;
    }
    closing = shutdown()
      .catch((error) => console.error(describe(error, [secret]).error))
      .then(() => {
        close(callback);
        server.closeAllConnections();
      });
    return server;
  };
  server.listen(0, "127.0.0.1", () => {
    if (injected) {
      runtime.start();
      return publish();
    }
    // Unfinished jobs resume before anyone can find the companion and change the store.
    runtime
      .start()
      .catch((error) => console.error(describe(error, [secret]).error))
      // The companion still works on this machine when the relay cannot start.
      .then(() => services.relay.start())
      .catch((error) => console.error(describe(error, [secret]).error))
      .then(publish);
  });
  return server;
}

// Starts on an empty library and store, then stops. An update runs this before it installs anything.
async function preflight() {
  const temp = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-preflight-")),
  );
  const connection = NodePath.join(temp, "connection.json");
  let server;
  try {
    await new Promise((resolve, reject) => {
      const options = { storeDir: NodePath.join(temp, "store"), onReady: resolve };
      const library = NodePath.join(temp, "library");
      server = start(library, connection, undefined, undefined, null, options);
      server.once("error", reject);
      setTimeout(reject, 45000, Error("The companion did not become ready.")).unref();
    });
    const response = await fetch(readJSON(connection).url + "projects", { redirect: "error" });
    const { extensions } = await response.json();
    const failed = extensions?.find((item) => item.error);
    if (!response.ok || !extensions || failed)
      throw Error(failed?.error ?? "The companion could not open a project.");
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    NodeFS.rmSync(temp, { recursive: true, force: true });
  }
}

// launchd starts the companion again after this exit code. So does supervise() in a terminal.
const RESTART = 75;
const supervised =
  process.env.T3_COMPANION_SUPERVISED === "1" ||
  process.env.XPC_SERVICE_NAME?.startsWith("local.t3-studio.companion.");

// Keeps a foreground companion in the same terminal across an update.
async function supervise(stopped = () => false) {
  let child;
  let failures = 0;
  for (const event of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(event, () => child?.exitCode === null && child.kill(event));
  while (!stopped()) {
    child = NodeChildProcess.spawn(
      process.execPath,
      [...process.execArgv, NodeURL.fileURLToPath(import.meta.url), ...process.argv.slice(2)],
      { stdio: "inherit", env: { ...process.env, T3_COMPANION_SUPERVISED: "1" } },
    );
    const code = await new Promise((resolve) => {
      child.once("error", () => resolve(1));
      child.once("close", (code) => resolve(code ?? 0));
    });
    if (code === RESTART) continue;
    if (code === 0 || !switching()) {
      process.exitCode = code;
      return;
    }
    // This process still has the previous release in memory, so it can undo a switch that
    // left the new companion unable to run at all.
    if (++failures > 3) restoreRelease("The new release could not start.");
  }
}
const restart = (stopped) => {
  if (supervised) process.exit(RESTART);
  return supervise(stopped);
};

async function main() {
  const { values, positionals } = parseArgs({
    options: { store: { type: "string" }, preflight: { type: "boolean", default: false } },
    allowPositionals: true,
  });
  if (values.preflight) return preflight();
  if (resumeSwitch()) return restart();
  const connection = NodeURL.fileURLToPath(
    new URL("../Frontend/studio-connect.json", import.meta.url),
  );
  if (!NodeFS.existsSync(NodePath.join(NodePath.dirname(connection), "index.html")))
    throw Error("Build the frontend first with npm run build.");
  if (NodeFS.existsSync(connection)) {
    const current = JSON.parse(NodeFS.readFileSync(connection, "utf8")).url;
    if (/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{64}\/$/.test(current)) {
      const live = await fetch(current + "health", {
        signal: AbortSignal.timeout(4000),
        redirect: "error",
      }).catch((e) => {
        if (e.cause?.code === "ECONNREFUSED") return null;
        throw e;
      });
      if (live)
        throw Error(
          "A companion is already running. Switch projects with the folder menu, or stop the companion to change libraries.",
        );
    }
  }
  activatePending(NodePath.dirname(connection));
  let stopping = false;
  async function handoff(action) {
    await new Promise((resolve) => server.close(resolve));
    try {
      withLock(() => applyRelease(action === "rollback"));
    } catch (error) {
      console.error(error.message);
      recordFailure(error.message);
    }
    if (stopping) return;
    process.removeAllListeners("SIGINT");
    process.removeAllListeners("SIGTERM");
    process.removeAllListeners("SIGHUP");
    await restart(() => stopping);
  }
  const server = start(
    NodePath.resolve(positionals[0] || NodePath.join(NodeOS.homedir(), "T3 Projects")),
    connection,
    undefined,
    undefined,
    updates({ handoff }),
    { storeDir: values.store, onReady: confirmSwitch, discovery: {} },
  );
  for (const event of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(event, () => {
      stopping = true;
      server.close();
      server.closeAllConnections();
    });
}
if (
  process.argv[1] &&
  NodeFS.existsSync(process.argv[1]) &&
  NodeFS.realpathSync(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
)
  await main();
