import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { Agent, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { HostError } from "./errors.mjs";
import { createPeer } from "./ipc.mjs";
import { counted, parseRange } from "./resources.mjs";

const entry = fileURLToPath(new URL("./ext-worker.mjs", import.meta.url));
// The companion's control URL is never part of this environment.
const allowed = [
  "HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "SystemRoot",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
];
const passed = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "cache-control",
];
const MAX_SIZE_CACHE = 512;
// These finish or release work, so they still run while an extension drains.
const releasing = /^(?:ack|cancel|cancel-export|revoke)(?:\/|$)/;
const unavailable = (message) => new HostError(503, message);

function privateFolder() {
  for (const base of [tmpdir(), "/tmp"]) {
    if (base !== "/tmp" && join(base, "t3e-XXXXXX", "w.sock").length > 100) continue;
    const dir = mkdtempSync(join(base, "t3e-"));
    chmodSync(dir, 0o700);
    return dir;
  }
}

export function createSupervisor({
  library,
  store,
  onChange = () => {},
  onEvent = () => {},
  delays = [1000, 2000, 4000],
  stableMs = 60000,
  log = (line) => console.error(line),
}) {
  const workers = new Map();
  const failures = new Map();
  let revoke = () => {};
  let generation = 0;
  let closed = false;

  function extension(id) {
    const found = store.resolve(id);
    if (!found) throw new HostError(404, "This extension is not installed.");
    return found;
  }
  function project(id) {
    const found = library.entries().find((item) => item.id === id);
    if (!found) throw new HostError(404, "Choose an existing project.");
    return found;
  }
  // The index only finds unfinished work for extensions that are not running.
  const savedJobs = (id) => store.readJobs(id).filter((job) => job.libraryId === library.id);
  const elsewhere = (id) => store.readJobs(id).filter((job) => job.libraryId !== library.id);
  const saveJobs = (id, projectId, jobs) => store.writeJobs(id, library.id, projectId, jobs);
  // Exports and cuts end with their process. Paid generations can still be recovered.
  async function forgetLost(id) {
    const saved = savedJobs(id);
    for (const projectId of new Set(saved.map((job) => job.projectId))) {
      const jobs = saved.filter((job) => job.projectId === projectId);
      const kept = jobs.filter((job) => !["export", "clip"].includes(job.kind));
      if (kept.length < jobs.length) await saveJobs(id, projectId, kept);
    }
  }
  async function scan(worker) {
    const projects = library.entries();
    const { jobs } = await worker.peer.call("pendingJobs", { projects }, 30000);
    for (const item of projects)
      await saveJobs(
        worker.id,
        item.id,
        jobs.filter((job) => job.projectId === item.id),
      );
    return jobs;
  }

  async function handleChild(worker, method, params) {
    if (method === "deliver") return deliver(worker, params);
    if (!worker.opened.has(params.projectId)) throw new HostError(403, "This project is not open.");
    if (method === "jobsChanged") {
      if (!Array.isArray(params.jobs)) throw new HostError(400, "Invalid job list.");
      return saveJobs(worker.id, params.projectId, params.jobs);
    }
    if (method === "event") {
      onEvent({ id: worker.id, ...params });
      return null;
    }
    throw new HostError(404, "Unknown host method.");
  }

  function launch(manifest) {
    const { id } = manifest;
    const dir = privateFolder();
    const socketPath =
      process.platform === "win32"
        ? "\\\\.\\pipe\\t3e-" + randomBytes(16).toString("hex")
        : join(dir, "w.sock");
    const secret = randomBytes(32).toString("hex");
    const env = Object.fromEntries(
      allowed.flatMap((name) =>
        process.env[name] === undefined ? [] : [[name, process.env[name]]],
      ),
    );
    const child = fork(entry, [], {
      cwd: manifest.dir,
      env,
      execArgv: [],
      serialization: "json",
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    const worker = {
      id,
      manifest,
      child,
      socketPath,
      secret,
      generation: ++generation,
      state: "starting",
      draining: false,
      opened: new Map(),
      work: 0,
      streams: new Set(),
      agent: new Agent({ keepAlive: true, maxSockets: 32, keepAliveMsecs: 15000 }),
      sizes: new Map(),
      started: Date.now(),
      exited: Promise.withResolvers(),
    };
    worker.peer = createPeer({
      first: 1,
      send: (message, done) => child.send(message, done),
      handle: (method, params) => handleChild(worker, method, params),
    });
    workers.set(id, worker);
    for (const stream of [child.stdout, child.stderr])
      createInterface({ input: stream }).on("line", (line) =>
        log(`[${id}] ${line.slice(0, 2000)}`),
      );
    child.on("message", (message) => void worker.peer.receive(message));
    const ended = () => {
      if (worker.state === "ended") return;
      const crashed = worker.state === "active";
      worker.state = "ended";
      worker.peer.close(unavailable(`${manifest.name} stopped. Try again shortly.`));
      for (const controller of worker.streams) controller.abort();
      worker.agent.destroy();
      worker.sizes.clear();
      if (workers.get(id) === worker) workers.delete(id);
      rmSync(dir, { recursive: true, force: true });
      forgetLost(id).catch((error) => log(`[${id}] ${error.message}`));
      if (crashed) {
        revoke(id);
        log(`[${id}] The extension process stopped unexpectedly.`);
        if (Date.now() - worker.started >= stableMs) failures.delete(id);
        retry(id, "The extension stopped unexpectedly.");
      }
      worker.exited.resolve();
      onChange(id);
    };
    child.once("exit", ended);
    child.once("error", ended);
    worker.ready = worker.peer
      .call(
        "initialize",
        {
          id,
          version: manifest.version,
          root: manifest.dir,
          main: manifest.main,
          socketPath,
          workerSecret: secret,
          generation: worker.generation,
        },
        20000,
      )
      .then(
        () => {
          if (worker.state !== "starting") throw unavailable(`${manifest.name} is stopping.`);
          worker.state = "active";
          onChange(id);
          return worker;
        },
        async (error) => {
          await halt(worker);
          throw unavailable(`${manifest.name} could not start. ${error.message}`);
        },
      );
    worker.ready.catch(() => {});
    return worker;
  }

  async function halt(worker) {
    if (worker.state === "ended") return;
    if (worker.state !== "stopping") {
      worker.state = "stopping";
      worker.halting = (async () => {
        await worker.peer.call("stop", {}, 5000).catch(() => {});
        if (worker.child.connected) worker.child.disconnect();
        const limit = new AbortController();
        await Promise.race([
          worker.exited.promise,
          delay(3000, undefined, { signal: limit.signal }).catch(() => {}),
        ]);
        limit.abort();
        if (worker.state !== "ended") worker.child.kill("SIGKILL");
        await worker.exited.promise;
      })();
    }
    return worker.halting;
  }

  function retry(id, message) {
    if (closed) return;
    const failure = failures.get(id) ?? { attempts: 0 };
    failure.error = message;
    failures.set(id, failure);
    if (failure.attempts >= delays.length) {
      failure.final = true;
      log(`[${id}] Stopped after ${failure.attempts} failed restarts.`);
      return onChange(id);
    }
    failure.timer = setTimeout(
      async () => {
        let worker;
        try {
          worker = launch(runnable(id));
          await worker.ready;
        } catch (error) {
          // Stop and activate remove this record, which ends the restart sequence.
          if (failures.get(id) === failure) retry(id, error.message);
          return;
        }
        await recover(worker).catch((error) => log(`[${id}] ${error.message}`));
      },
      delays[failure.attempts++],
    );
  }

  function runnable(id) {
    const manifest = extension(id);
    if (!manifest.enabled) throw new HostError(404, `${manifest.name} is not enabled.`);
    if (!manifest.main) throw new HostError(404, `${manifest.name} has no native worker.`);
    if (!manifest.nativeApproved)
      throw new HostError(
        403,
        `Approve native access for ${manifest.name} first.`,
        "NATIVE_APPROVAL_REQUIRED",
      );
    return manifest;
  }

  async function ensure(id, { release = false } = {}) {
    const manifest = runnable(id);
    let worker = workers.get(manifest.id);
    if (!worker) {
      if (closed || failures.has(manifest.id))
        throw unavailable(`${manifest.name} is not running. Reload it in Extensions.`);
      worker = launch(manifest);
    }
    if (worker.state === "stopping") throw unavailable(`${manifest.name} is stopping.`);
    if (worker.draining && !release)
      throw new HostError(409, `${manifest.name} is finishing its work.`, "EXTENSION_DRAINING");
    return worker.ready;
  }

  async function openIn(worker, projectId) {
    let opening = worker.opened.get(projectId);
    if (!opening) {
      const item = project(projectId);
      const params = {
        project: { id: item.id, name: item.name, path: item.path },
        dataDir: join(store.storeDir, "data", worker.id, library.id, projectId),
      };
      opening = worker.peer.call("openProject", params);
      worker.opened.set(projectId, opening);
      opening.catch(() => worker.opened.delete(projectId));
    }
    await opening;
  }

  async function working(worker, run) {
    worker.work++;
    try {
      return await run();
    } finally {
      worker.work--;
    }
  }

  // Opening a project lets its plugin resume receipted work or mark an unclear submission.
  async function recover(worker) {
    const jobs = await scan(worker);
    const ids = new Set(
      jobs
        .filter((job) => job.resumable || job.status === "submitting")
        .map((job) => job.projectId),
    );
    for (const id of ids)
      await openIn(worker, id).catch((error) => log(`[${worker.id}] ${error.message}`));
  }

  async function deliver(worker, { projectId, to, resource }) {
    const source = worker.manifest;
    if (!worker.opened.has(projectId)) throw new HostError(403, "This project is not open.");
    const target = runnable(String(to));
    if (
      !source.permissions.includes("handoff.send:" + target.id) ||
      !target.permissions.includes("handoff.receive")
    )
      throw new HostError(403, "This handoff is not allowed.");
    const { type, path, name } = resource ?? {};
    if (
      typeof type !== "string" ||
      typeof path !== "string" ||
      typeof name !== "string" ||
      !name ||
      name.length > 200 ||
      /[\\/\x00-\x1f]/.test(name)
    )
      throw new HostError(400, "Invalid handoff.");
    const base = join(await realpath(project(projectId).path), "Clips");
    const info = await lstat(path).catch(() => null);
    const file = info?.isFile() ? await realpath(path) : "";
    if (!file.startsWith(base + sep))
      throw new HostError(403, "Only files from this project's Clips folder can be sent.");
    return working(worker, async () => {
      const receiver = await ensure(target.id);
      return working(receiver, async () => {
        await openIn(receiver, projectId);
        return receiver.peer.call("receive", { projectId, resource: { type, path: file, name } });
      });
    });
  }

  async function send(worker, { projectId, route, method, headers = {}, body, signal }) {
    const req = httpRequest({
      socketPath: worker.socketPath,
      path: `/project/${projectId}/${route}`,
      method,
      // Reuse keep-alive Unix sockets for reads; keep uploads unpooled so early replies never taint a pooled socket.
      agent: body ? false : worker.agent,
      signal,
      // The worker must not close first. It can reply before this side has flushed the end of an
      // upload, and the failed write would then discard the reply. The unpooled agent closes it.
      headers: { "x-t3e-worker": worker.secret, connection: "keep-alive", ...headers },
    });
    const response = once(req, "response").then(([res]) => res);
    response.catch(() => {});
    req.on("error", () => {});
    let rejected;
    if (body)
      pipeline(body, req).catch((error) => {
        if (error instanceof HostError) rejected = error;
        req.destroy(error);
      });
    else req.end();
    try {
      return await response;
    } catch (error) {
      // Ending the request early also reports a closed socket, which hides the real reason.
      if (rejected) throw rejected;
      if (signal.aborted) throw error;
      throw unavailable("The extension did not answer.");
    }
  }

  async function failed(response) {
    let text = "";
    response.setEncoding("utf8");
    for await (const chunk of response) if ((text += chunk).length > 65536) break;
    let data = {};
    try {
      data = JSON.parse(text) ?? {};
    } catch {
      // A plugin may answer a missing file without a body.
    }
    const status = response.statusCode >= 400 ? response.statusCode : 503;
    return new HostError(status, data.error ?? "Not found.", data.code);
  }

  function rememberSize(worker, key, size) {
    if (!Number.isSafeInteger(size) || size < 0) return;
    if (worker.sizes.size >= MAX_SIZE_CACHE && !worker.sizes.has(key))
      worker.sizes.delete(worker.sizes.keys().next().value);
    worker.sizes.set(key, size);
  }
  function sizeFromResponse(response) {
    if (response.statusCode === 200 && response.headers["content-length"] !== undefined) {
      const size = Number(response.headers["content-length"]);
      return Number.isSafeInteger(size) ? size : null;
    }
    if (response.statusCode === 206 && typeof response.headers["content-range"] === "string") {
      const slash = response.headers["content-range"].lastIndexOf("/");
      if (slash > 0) {
        const size = Number(response.headers["content-range"].slice(slash + 1));
        return Number.isSafeInteger(size) ? size : null;
      }
    }
    return null;
  }
  async function rangeFor(worker, request, header, res, bypassCache = false) {
    const key = request.projectId + "/" + request.route;
    let size = bypassCache ? undefined : worker.sizes.get(key);
    let cached = size !== undefined;
    if (!cached) {
      const probe = await send(worker, { ...request, method: "HEAD" });
      probe.resume();
      if (probe.statusCode !== 200) throw new HostError(404, "Not found.");
      const parsed = Number(probe.headers["content-length"]);
      if (!probe.headers["content-length"] || !Number.isSafeInteger(parsed))
        return { headers: {}, cached: false };
      size = parsed;
      rememberSize(worker, key, size);
    }
    const range = parseRange(header, size);
    if (range) return { headers: { range: `bytes=${range.start}-${range.end}` }, cached };
    res.setHeader("Content-Range", "bytes */" + size);
    throw new HostError(416, "This byte range is not available.");
  }

  // Copies one media response or upload between the companion and the worker's private socket.
  async function stream(id, { projectId, route, method, range, upload, res, signal }) {
    const worker = await ensure(id, { release: !upload });
    const controller = new AbortController();
    const stop = () => controller.abort();
    const left = () => res.writableFinished || stop();
    worker.streams.add(controller);
    signal?.addEventListener("abort", stop, { once: true });
    res.once("close", left);
    if (upload) worker.work++;
    try {
      if (signal?.aborted) stop();
      await openIn(worker, projectId);
      const request = { projectId, route, signal: controller.signal };
      const key = projectId + "/" + route;
      const ranged = range
        ? await rangeFor(worker, request, range, res)
        : { headers: {}, cached: false };
      let headers = ranged.headers;
      if (upload) {
        headers["content-type"] = upload.contentType;
        if (upload.size !== undefined) headers["content-length"] = upload.size;
      }
      const body = upload && counted(upload.source, upload.limit, upload.size);
      let response = await send(worker, { ...request, method, headers, body });
      if (
        !upload &&
        ranged.cached &&
        (response.statusCode === 404 || response.statusCode === 416)
      ) {
        response.resume();
        worker.sizes.delete(key);
        headers = (await rangeFor(worker, request, range, res, true)).headers;
        response = await send(worker, { ...request, method, headers });
      }
      if (response.statusCode < 200 || response.statusCode >= 300) throw await failed(response);
      if (!upload) {
        const known = sizeFromResponse(response);
        if (known !== null) rememberSize(worker, key, known);
      }
      for (const name of passed)
        if (response.headers[name] !== undefined) res.setHeader(name, response.headers[name]);
      res.writeHead(response.statusCode);
      await pipeline(response, res, { signal: controller.signal });
      upload?.source.resume();
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      res.destroy();
    } finally {
      if (upload) worker.work--;
      worker.streams.delete(controller);
      signal?.removeEventListener("abort", stop);
      res.off("close", left);
      // An early reply can leave an upload unread.
      stop();
    }
  }

  async function isBusy(worker) {
    if (worker.work > 0) return true;
    if (worker.state !== "active") return false;
    // A worker that cannot answer may still be writing, so it counts as busy.
    return worker.peer.call("busy", {}, 5000).then(
      (result) => result.busy === true,
      () => worker.state === "active",
    );
  }

  return {
    onRevoke(callback) {
      revoke = callback;
    },
    // Lifecycle calls this with a chosen version. It clears earlier failures and ends a drain.
    async activate(id) {
      const manifest = extension(id);
      clearTimeout(failures.get(manifest.id)?.timer);
      failures.delete(manifest.id);
      if (!manifest.main) return;
      const current = workers.get(manifest.id);
      if (
        current &&
        (current.state === "stopping" || current.manifest.digest !== manifest.digest)
      ) {
        revoke(manifest.id);
        await halt(current);
      }
      const worker = workers.get(manifest.id) ?? launch(manifest);
      worker.draining = false;
      await worker.ready;
      await recover(worker);
      onChange(manifest.id);
    },
    async openProject(id, projectId) {
      const manifest = extension(id);
      project(projectId);
      if (!manifest.main) return;
      await openIn(await ensure(id), projectId);
    },
    async rpc(id, { projectId, method, route, data, viewInstanceId }) {
      const worker = await ensure(id, { release: method === "GET" || releasing.test(route) });
      const run = async () => {
        await openIn(worker, projectId);
        return worker.peer.call("handleRpc", { projectId, method, route, data, viewInstanceId });
      };
      return method === "GET" || releasing.test(route) ? run() : working(worker, run);
    },
    stream,
    async execute(id, { command, projectId, args = {} }) {
      const manifest = extension(id);
      const declared = manifest.contributes.commands.find((item) => item.id === command);
      if (!manifest.enabled || !declared)
        throw new HostError(404, "This command is not available.");
      project(projectId);
      // A command with a view only asks the host to show that view.
      if (declared.view) return { view: declared.view };
      const worker = await ensure(id);
      return working(worker, async () => {
        await openIn(worker, projectId);
        return worker.peer.call("executeCommand", { projectId, command, args });
      });
    },
    async agent(id, { name, arguments: args }) {
      const worker = await ensure(id);
      return working(worker, () => worker.peer.call("agent", { name, arguments: args }));
    },
    async busy(id) {
      const worker = workers.get(id);
      return worker ? isBusy(worker) : false;
    },
    async anyBusy() {
      return (await Promise.all([...workers.values()].map(isBusy))).some(Boolean);
    },
    async pendingJobs(id) {
      const worker = workers.get(id);
      if (worker?.state !== "active") return store.readJobs(id);
      return [...(await scan(worker)), ...elsewhere(id)];
    },
    async drain(id, deadlineMs = 30000) {
      const worker = workers.get(id);
      if (!worker || worker.state !== "active") return { busy: false, jobs: savedJobs(id) };
      worker.draining = true;
      onChange(id);
      const deadline = Date.now() + deadlineMs;
      try {
        while (worker.work > 0 && Date.now() < deadline) await delay(50);
        const left = Math.max(0, deadline - Date.now());
        const result = await worker.peer.call("drain", { deadlineMs: left }, left + 10000);
        if (!result.busy && worker.work === 0) return result;
        worker.draining = false;
        onChange(id);
        return { ...result, busy: true };
      } catch (error) {
        worker.draining = false;
        throw error;
      }
    },
    async stop(id) {
      clearTimeout(failures.get(id)?.timer);
      failures.delete(id);
      revoke(id);
      const worker = workers.get(id);
      if (worker) await halt(worker);
    },
    revokeSessions: (id) => revoke(id),
    async disposeView(id, projectId, viewInstanceId) {
      const worker = workers.get(id);
      if (worker?.state !== "active" || !worker.opened.has(projectId)) return;
      await worker.peer.call("disposeView", { projectId, viewInstanceId }, 5000);
    },
    generation: (id) => {
      const worker = workers.get(id);
      return worker?.state === "active" ? worker.generation : 0;
    },
    status(id) {
      const worker = workers.get(id);
      if (worker) return worker.draining || worker.state === "stopping" ? "draining" : "active";
      if (failures.has(id)) return "failed";
      return "idle";
    },
    error: (id) => (workers.has(id) ? undefined : failures.get(id)?.error),
    // Runs before the companion publishes its address.
    async start() {
      const enabled = store.list().filter((item) => item.enabled && item.trust === "native");
      await Promise.all(
        enabled.map(async ({ id }) => {
          try {
            const manifest = runnable(id);
            if (!manifest.activationEvents.includes("onStartupFinished") && !savedJobs(id).length)
              return;
            const worker = workers.get(id) ?? launch(manifest);
            await worker.ready;
            await recover(worker);
          } catch (error) {
            log(`[${id}] ${error.message}`);
            if (!workers.has(id) && !failures.has(id) && error.status === 503)
              retry(id, error.message);
          }
        }),
      );
    },
    async close() {
      closed = true;
      for (const failure of failures.values()) clearTimeout(failure.timer);
      await Promise.all([...workers.values()].map(halt));
    },
  };
}
