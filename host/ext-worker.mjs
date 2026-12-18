// Runs one native extension. Control messages use IPC. Media and uploads use a private socket.
import { timingSafeEqual } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { HostError, describe } from "./errors.mjs";
import { createPeer } from "./ipc.mjs";

const MAX_REPLY = 12 * 1024 * 1024;
const instances = new Map();
const projects = new Map();
const reported = new Map();
let context;
let extension;
let server;
let stopping;

const peer = createPeer({
  first: 2,
  send: (message, done) => process.send(message, done),
  handle: (method, params) => {
    if (!Object.hasOwn(methods, method)) throw new HostError(404, "Unknown worker method.");
    return methods[method](params);
  },
});

const busy = () => [...instances.values()].some((instance) => instance.busy?.());

function instance(projectId) {
  const found = instances.get(projectId);
  if (!found) throw new HostError(404, "This project is not open.");
  return found;
}

async function jobsIn(project) {
  const open = instances.get(project.id);
  try {
    const jobs = open?.pendingJobs
      ? await open.pendingJobs()
      : await extension.pendingJobs?.(project);
    if (jobs) return jobs.map((job) => ({ ...job, projectId: project.id }));
    if (open || !extension.shouldResume?.(project)) return [];
    const job = { key: "resume", kind: "generation", status: "unknown" };
    return [{ ...job, projectId: project.id, resumable: true, blocksLifecycle: false }];
  } catch {
    const job = { key: "unreadable", kind: "generation", status: "interrupted" };
    return [{ ...job, projectId: project.id, resumable: false, blocksLifecycle: true }];
  }
}
const jobsFor = async (list) => (await Promise.all(list.map(jobsIn))).flat();

async function report(projectId, jobs) {
  const state = JSON.stringify(jobs);
  if (stopping || state === (reported.get(projectId) ?? "[]")) return;
  reported.set(projectId, state);
  // A later report retries. The plugin's own job file stays authoritative.
  await peer.call("jobsChanged", { projectId, jobs }).catch(() => reported.delete(projectId));
}
let reporting = false;
async function reportJobs() {
  if (reporting || stopping || !projects.size) return;
  reporting = true;
  try {
    await Promise.all(
      [...projects.values()].map(async (project) => report(project.id, await jobsIn(project))),
    );
  } finally {
    reporting = false;
  }
}

class Capture extends Writable {
  statusCode = 200;
  headersSent = false;
  chunks = [];
  size = 0;
  hasValue = false;
  value = null;
  setHeader() {
    return this;
  }
  writeHead(status) {
    this.statusCode = status;
    this.headersSent = true;
    return this;
  }
  _write(chunk, _encoding, done) {
    this.size += chunk.length;
    if (this.size > MAX_REPLY) return done(new HostError(413, "This reply is too large."));
    this.chunks.push(chunk);
    done();
  }
}
const replyTo =
  (res) =>
  (data, status = 200) => {
    if (res instanceof Capture) {
      res.value = data ?? null;
      res.hasValue = true;
      res.writeHead(status);
      return res.end();
    }
    return res
      .writeHead(status, { "Content-Type": "application/json" })
      .end(JSON.stringify(data ?? null));
  };

// Runs an existing HTTP handler for a JSON operation, without a socket.
async function callHandler(target, { method, route, data }) {
  const [name, id, file] = route.split("/");
  const payload = data ?? {};
  const req = Object.assign(
    new Readable({
      read() {
        this.push(Buffer.from(JSON.stringify(payload)));
        this.push(null);
      },
    }),
    {
      method,
      url: "/" + route,
      headers: { "content-type": "application/json" },
    },
  );
  const res = new Capture();
  const ended = finished(res);
  ended.catch(() => {});
  const read = async () => payload;
  await target.handle({ req, res, reply: replyTo(res), route: name, id, file, read });
  await ended;
  let result = null;
  if (res.hasValue) {
    result = res.value;
  } else {
    try {
      if (res.size) result = JSON.parse(Buffer.concat(res.chunks).toString("utf8"));
    } catch {
      throw new HostError(400, "This route does not return JSON.");
    }
  }
  if (res.statusCode >= 400)
    throw new HostError(res.statusCode, result?.error ?? "Not found.", result?.code);
  return result;
}

// A view may only name itself, so one webview cannot read or revoke another's scenes.
function bindView({ route, data, viewInstanceId, ...rest }) {
  if (!viewInstanceId) return { ...rest, route, data };
  return {
    ...rest,
    viewInstanceId,
    route: route.replace(/^state\/[^/]+$/, "state/" + viewInstanceId),
    data: data && Object.hasOwn(data, "view") ? { ...data, view: viewInstanceId } : data,
  };
}

function checkSize(result) {
  if (Buffer.byteLength(JSON.stringify(result ?? null)) > MAX_REPLY)
    throw new HostError(413, "This reply is too large.");
  return result;
}

function callAgent({ name, arguments: args }) {
  const open = [...instances.values()];
  const owner = open.find((item) => item.scenes?.has?.(args.scene)) ?? open[0];
  if (!owner) throw new HostError(400, "Open the extension and share a scene again.");
  if (owner.agent) return owner.agent({ name, arguments: args });
  return callHandler(owner, { method: "POST", route: "agent", data: { ...args, tool: name } });
}

async function serve(req, res) {
  const given = Buffer.from(String(req.headers["x-t3e-worker"] ?? ""));
  const secret = Buffer.from(context.workerSecret);
  if (given.length !== secret.length || !timingSafeEqual(given, secret))
    return res.writeHead(403).end();
  const reply = replyTo(res);
  try {
    const [, scope, projectId, route, id, file] = req.url.split("/");
    if (scope !== "project") throw new HostError(404, "Not found.");
    if (req.method === "HEAD") headOnly(req, res);
    const read = () => Promise.reject(new HostError(400, "This route does not accept JSON."));
    await instance(projectId).handle({ req, res, reply, route, id, file, read });
  } catch (error) {
    if (res.headersSent) return res.destroy();
    const missing = req.method !== "POST" && error.code === "ENOENT";
    const { status, ...body } = describe(missing ? new HostError(404, "Not found.") : error);
    reply(body, status);
  }
}

// Plugins implement GET. This returns the same headers without reading the file.
function headOnly(req, res) {
  const { writeHead, end } = res;
  req.method = "GET";
  req.t3HeadOnly = true;
  res.write = () => false;
  res.end = () => res;
  res.on("pipe", (source) => {
    source.unpipe(res);
    source.destroy();
  });
  res.writeHead = (...args) => {
    writeHead.apply(res, args);
    setImmediate(() => end.call(res));
    return res;
  };
}

async function shutdown() {
  stopping ??= (async () => {
    clearInterval(timer);
    for (const open of instances.values()) {
      try {
        await open.stop?.();
      } catch (error) {
        console.error(error.message);
      }
    }
    // Cancelled jobs remove their temporary files after the abort signal.
    for (let i = 0; i < 30 && busy(); i++) await delay(50);
    server?.close();
    server?.closeAllConnections();
  })();
  return stopping;
}

const methods = {
  async initialize(params) {
    if (context) throw new HostError(409, "This worker is already running.");
    context = params;
    extension = await import(pathToFileURL(join(params.root, params.main)));
    if (typeof extension.open !== "function")
      throw new HostError(400, "The extension does not export open().");
    server = createServer((req, res) => void serve(req, res));
    server.requestTimeout = 0;
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(params.socketPath, resolve);
    });
    if (process.platform !== "win32") chmodSync(params.socketPath, 0o600);
    return { ready: true };
  },
  async openProject({ project, dataDir }) {
    if (instances.has(project.id)) return { opened: true };
    const value = await extension.open({
      project,
      dataDir,
      peers: () => [...instances.values()],
      busy,
      deliver: (to, resource) => peer.call("deliver", { projectId: project.id, to, resource }),
      jobsChanged: (jobs) =>
        report(
          project.id,
          jobs.map((job) => ({ ...job, projectId: project.id })),
        ),
      emit: (name, data) => peer.call("event", { projectId: project.id, name, data }),
    });
    instances.set(project.id, value);
    projects.set(project.id, project);
    return { opened: true };
  },
  async handleRpc(params) {
    const target = instance(params.projectId);
    const { projectId: _, ...request } = bindView(params);
    try {
      return checkSize(
        await (target.handleRpc ? target.handleRpc(request) : callHandler(target, request)),
      );
    } finally {
      if (request.method === "POST") void reportJobs();
    }
  },
  async executeCommand({ projectId, command, args }) {
    const target = instance(projectId);
    if (!target.executeCommand) throw new HostError(404, "This command is not available.");
    return checkSize(await target.executeCommand({ command, args }));
  },
  async receive({ projectId, resource }) {
    const target = instance(projectId);
    if (!target.receive) throw new HostError(400, "Destination cannot receive files");
    return target.receive(resource);
  },
  busy: () => ({ busy: busy() }),
  async pendingJobs({ projects: list }) {
    return { jobs: await jobsFor(list) };
  },
  async agent(params) {
    return checkSize(await callAgent(params));
  },
  async disposeView({ projectId, viewInstanceId }) {
    const target = instances.get(projectId);
    if (target?.disposeView) await target.disposeView(viewInstanceId);
    else target?.scenes?.revoke?.(viewInstanceId);
  },
  async drain({ deadlineMs }) {
    const deadline = Date.now() + deadlineMs;
    await Promise.all([...instances.values()].map((open) => open.drain?.({ deadlineMs })));
    while (busy() && Date.now() < deadline) await delay(100);
    return { busy: busy(), jobs: await jobsFor([...projects.values()]) };
  },
  stop: shutdown,
};

const timer = setInterval(reportJobs, 2000);
timer.unref();
process.umask(0o077);
process.on("message", (message) => void peer.receive(message));
// The host disconnects after a clean stop. It also disconnects when it dies.
process.on("disconnect", async () => {
  peer.close(new HostError(503, "The companion stopped."));
  await shutdown();
  if (context && process.platform !== "win32")
    rmSync(dirname(context.socketPath), { recursive: true, force: true });
  process.exit(0);
});
