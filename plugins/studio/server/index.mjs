import { timelineImages } from "./timeline-images.mjs";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import { validate } from "../shared/model.ts";
import { sceneBridge } from "./scenes.mjs";
import { generator, generationPendingJob, readJobRecord } from "./generate.mjs";
import { ingest, exportManager, run } from "./media.mjs";

const MAX_UPLOAD = 536870912;
const MAX_FRAME = 20000000;
const DECLARED_TOOLS = new Set(
  JSON.parse(NodeFS.readFileSync(new URL("./tools.json", import.meta.url), "utf8")).map(
    (tool) => tool.name,
  ),
);

function httpError(status, code, message) {
  const error = Error(message);
  error.status = status;
  error.statusCode = status;
  error.code = code;
  return error;
}

export function parseByteRange(header, size) {
  if (header === undefined) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match || (!match[1] && !match[2])) return false;
  if (size <= 0) return false;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return false;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return false;
  if (!match[2]) return { start, end: size - 1 };
  const end = Number(match[2]);
  if (!Number.isSafeInteger(end) || end < start) return false;
  return { start, end: Math.min(size - 1, end) };
}

function media(req, res, file, video) {
  let stat;
  try {
    stat = NodeFS.statSync(file);
  } catch (error) {
    if (error.code === "ENOENT") return res.writeHead(404).end();
    throw error;
  }
  if (!stat.isFile()) return res.writeHead(404).end();
  const size = stat.size;
  const range = parseByteRange(req.headers.range, size);
  if (range === false)
    return res
      .writeHead(416, { "Content-Range": "bytes */" + size, "Accept-Ranges": "bytes" })
      .end();
  const bounds = range ?? { start: 0, end: Math.max(0, size - 1) };
  const length = range ? bounds.end - bounds.start + 1 : size;
  const headers = {
    "Content-Type": video ? "video/mp4" : "image/jpeg",
    "Content-Length": length,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=3600",
    ...(range ? { "Content-Range": `bytes ${bounds.start}-${bounds.end}/${size}` } : {}),
  };
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === "HEAD" || req.t3HeadOnly || length === 0) return res.end();
  const stream = NodeFS.createReadStream(file, { start: bounds.start, end: bounds.end });
  res.on("close", () => stream.destroy());
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

function boundedStream(limit, message) {
  let total = 0;
  return new NodeStream.Transform({
    transform(chunk, _, done) {
      total += chunk.length;
      if (total > limit) return done(httpError(413, "TOO_LARGE", message));
      done(null, chunk);
    },
  });
}

function openProject(root, generationCli, onJobChange) {
  NodeFS.mkdirSync(NodePath.join(root, "frames"), { recursive: true });
  const fileCache = new Map();
  const statStamp = (full) => {
    const info = NodeFS.statSync(full, { bigint: true, throwIfNoEntry: false });
    return info ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` : null;
  };
  const save = (file, data) => {
    const target = NodePath.join(root, file);
    const tmp = NodePath.join(root, NodeCrypto.randomUUID() + ".tmp");
    NodeFS.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
    NodeFS.renameSync(tmp, target);
    fileCache.delete(file);
    if (file === "job.json") {
      if (["complete", "cancelled", "archived"].includes(data.status))
        save("receipt-" + data.key + ".json", data);
      onJobChange?.();
    }
  };
  const load = (file, fallback) => {
    const full = NodePath.join(root, file);
    const stamp = statStamp(full);
    if (stamp === null) {
      fileCache.delete(file);
      return fallback;
    }
    const cached = fileCache.get(file);
    if (cached && cached.stamp === stamp) return cached.value;
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(full, "utf8"));
      fileCache.set(file, { stamp, value: parsed });
      return parsed;
    } catch (e) {
      fileCache.delete(file);
      if (e.code === "ENOENT") return fallback;
      throw e;
    }
  };
  if (
    !NodeFS.existsSync(NodePath.join(root, "timeline.json")) &&
    !NodeFS.existsSync(NodePath.join(root, "last-good.json"))
  )
    save("timeline.json", { ratio: "16:9", clips: [] });
  const images = timelineImages(root);
  const assets = () => load("assets.json", []);
  const add = async (file, name, id) => {
    if (id && assets().some((asset) => asset.id === id)) return;
    const mediaDir = id ? NodePath.join(root, "media", id) : null;
    const source = mediaDir ? NodePath.join(mediaDir, "source") : null;
    let orphan;
    if (mediaDir && NodeFS.existsSync(mediaDir)) {
      orphan = NodePath.join(root, "generations", id, "unfinished-" + NodeCrypto.randomUUID());
      NodeFS.renameSync(mediaDir, orphan);
      if (file === source) file = NodePath.join(orphan, "source");
    }
    const a = await ingest(root, file, name, id);
    save("assets.json", [...assets(), a]);
    if (orphan) {
      // Only remove generated previews. Leave any unrecognized files intact.
      for (const f of ["preview.mp4", "strip.jpg", "wave.png"])
        NodeFS.rmSync(NodePath.join(orphan, f), { force: true });
      if (!NodeFS.readdirSync(orphan).length) NodeFS.rmdirSync(orphan);
    }
    return a;
  };
  const gen = generator(root, load, save, add, generationCli);
  const exports = exportManager(root, onJobChange);
  const digest = (s) => NodeCrypto.createHash("sha256").update(s).digest("hex");
  const timeline = NodePath.join(root, "timeline.json");
  const assetsFile = NodePath.join(root, "assets.json");
  let lastRevision;
  let cachedSnapshot = null;
  function recover() {
    const backup = validate(load("last-good.json"), assets());
    if (!NodeFS.existsSync(timeline)) {
      NodeFS.writeFileSync(timeline, JSON.stringify(backup, null, 2) + "\n", { flag: "wx" });
      cachedSnapshot = null;
      return;
    }
    const raw = NodeFS.readFileSync(timeline);
    try {
      validate(JSON.parse(raw), assets());
    } catch {
      NodeFS.writeFileSync(
        NodePath.join(root, "invalid-" + NodeCrypto.randomUUID() + ".json"),
        raw,
        { flag: "wx" },
      );
      save("timeline.json", backup);
      cachedSnapshot = null;
      return;
    }
    throw Error("The timeline is valid again. Refresh before editing.");
  }
  const snapshot = (mutable = false) => {
    const timelineStamp = statStamp(timeline);
    const assetsStamp = statStamp(assetsFile);
    if (
      cachedSnapshot &&
      cachedSnapshot.timelineStamp === timelineStamp &&
      cachedSnapshot.assetsStamp === assetsStamp
    ) {
      return {
        path: root,
        cut: mutable ? structuredClone(cachedSnapshot.cut) : cachedSnapshot.cut,
        assets: cachedSnapshot.assets,
        revision: cachedSnapshot.revision,
        job: gen.job(),
        output: exports.status(),
      };
    }
    const list = assets();
    if (!list.every((a) => /^[a-f0-9-]{36}$/.test(a.id))) throw Error("Invalid asset identifier.");
    let cut;
    try {
      cut = validate(load("timeline.json"), list);
    } catch (e) {
      cachedSnapshot = null;
      throw Error(
        "Invalid timeline. " +
          (e instanceof SyntaxError ? "Check timeline.json for incomplete JSON." : e.message),
        { cause: e },
      );
    }
    const revision = digest(JSON.stringify(cut));
    if (revision !== lastRevision) {
      save("last-good.json", cut);
      lastRevision = revision;
    }
    cachedSnapshot = { timelineStamp, assetsStamp, cut, assets: list, revision };
    return {
      path: root,
      cut: mutable ? structuredClone(cut) : cut,
      assets: list,
      revision,
      job: gen.job(),
      output: exports.status(),
    };
  };
  const scenes = sceneBridge(root, () => snapshot(true), save, exports);
  const busy = () =>
    ["submitting", "waiting", "preparing"].includes(gen.job()?.status) ||
    exports.status()?.stage === "rendering";
  return { root, gen, exports, images, assets, save, add, snapshot, digest, scenes, recover, busy };
}

export function shouldResume(project) {
  if (!project?.path) return false;
  const { exists, corrupt, record } = readJobRecord(project.path);
  if (!exists || corrupt || !record) return false;
  if (record.status === "submitting") return true;
  return Boolean(record.id && (record.status === "waiting" || record.status === "preparing"));
}

export function pendingJobs(project) {
  if (!project?.path) return [];
  const { exists, corrupt, record } = readJobRecord(project.path);
  if (!exists) return [];
  const item = generationPendingJob(project.id, record, corrupt);
  return item ? [item] : [];
}

export function open({ project, generationCli, peers = () => [], busy: hostBusy, jobsChanged }) {
  let draining = false;
  const activeUploads = new Set();
  const notifyJobs = () => {
    if (jobsChanged) void Promise.resolve(jobsChanged(currentPendingJobs())).catch(() => {});
  };
  const {
    root,
    gen,
    exports,
    images,
    assets,
    save,
    add,
    snapshot,
    digest,
    scenes,
    recover,
    busy: projectBusy,
  } = openProject(project.path, generationCli, notifyJobs);
  gen.resume();

  const isBusy = () => projectBusy() || activeUploads.size > 0;
  const processing = () => (hostBusy ? hostBusy() : isBusy());

  function currentPendingJobs() {
    const list = [];
    const jobRecord = gen.job();
    const pendingGen = generationPendingJob(project.id, jobRecord, jobRecord?.key === "invalid");
    if (pendingGen) list.push(pendingGen);
    const output = exports.status();
    if (output?.stage === "rendering") {
      list.push({
        projectId: project.id,
        key: output.id,
        kind: "export",
        status: "rendering",
        resumable: false,
        blocksLifecycle: true,
      });
    }
    return list;
  }

  function ensureAcceptingWork() {
    if (draining) throw httpError(409, "EXTENSION_BUSY", "Studio is draining.");
  }

  async function trackUpload(taskFn) {
    ensureAcceptingWork();
    let resolveDone;
    const marker = new Promise((resolve) => {
      resolveDone = resolve;
    });
    activeUploads.add(marker);
    try {
      return await taskFn();
    } finally {
      activeUploads.delete(marker);
      resolveDone();
    }
  }

  async function invokeAgent(input) {
    const tool = input?.name ?? input?.tool;
    const args = input?.name !== undefined ? (input.arguments ?? {}) : (input ?? {});
    if (typeof tool !== "string" || !DECLARED_TOOLS.has(tool))
      throw httpError(400, "INVALID_REQUEST", "Unknown Studio action.");
    if (!args || typeof args !== "object" || Array.isArray(args) || typeof args.scene !== "string")
      throw httpError(400, "INVALID_REQUEST", "Use Ask agent in Studio to share this scene again.");
    if (tool === "studio_export") ensureAcceptingWork();
    const owner = peers().find((p) => p.scenes?.has?.(args.scene));
    return await (owner?.scenes ?? scenes).invoke({ ...args, tool });
  }

  async function dispatchJson({
    method,
    action,
    id,
    extra,
    data = {},
    viewInstanceId,
    allowAgent,
  }) {
    if (method === "GET") {
      if (action === "state" && extra === undefined) {
        const state = snapshot();
        const view = viewInstanceId || id;
        return {
          ...state,
          processing: processing(),
          transport: view ? scenes.command(view, state.revision) : undefined,
        };
      }
      throw httpError(404, "NOT_FOUND", "Not found.");
    }
    if (method !== "POST") throw httpError(405, "METHOD_NOT_ALLOWED", "Method not allowed.");
    if (id !== undefined || extra !== undefined) throw httpError(404, "NOT_FOUND", "Not found.");
    if (action === "cancel-export") {
      exports.cancel(data.id);
      return {};
    }
    if (action === "restore") {
      recover();
      return snapshot();
    }
    if (action === "cancel") {
      await gen.cancel(data.key);
      return {};
    }
    if (action === "archive") {
      gen.archive(data.key);
      return {};
    }
    if (action === "share")
      return await scenes.share(viewInstanceId ? { ...data, view: viewInstanceId } : data);
    if (action === "agent") {
      if (!allowAgent) throw httpError(403, "DENIED", "Agent calls are not allowed over view RPC.");
      return await invokeAgent(data);
    }
    if (action === "ack") return { remaining: scenes.ack(viewInstanceId || data.view, data.id) };
    if (action === "revoke") {
      scenes.revoke(viewInstanceId || data.view);
      return {};
    }
    if (action === "quote") {
      ensureAcceptingWork();
      return await gen.quote(data);
    }
    if (action === "generate") {
      ensureAcceptingWork();
      return await gen.submit(data.key);
    }
    if (action === "retry") {
      ensureAcceptingWork();
      await gen.retry(data.key);
      return {};
    }
    if (action === "save" || action === "export-start" || action === "export") {
      const state = snapshot();
      if (state.revision !== data.revision)
        throw httpError(409, "CONFLICT", "The timeline changed. Review it and retry your edit.");
      if (action === "save") {
        save("timeline.json", validate(data.cut, state.assets));
        return snapshot();
      }
      ensureAcceptingWork();
      if (action === "export-start") return exports.begin(state.cut, state.assets, data.settings);
      return { path: await exports.run(state.cut, state.assets) };
    }
    throw httpError(404, "NOT_FOUND", "Not found.");
  }

  return {
    scenes,
    busy: isBusy,
    pendingJobs: currentPendingJobs,
    agent: invokeAgent,
    disposeView(arg) {
      const view = typeof arg === "string" ? arg : (arg?.viewInstanceId ?? arg?.view);
      if (!view) return null;
      scenes.revoke(view);
      for (const peer of peers()) peer.scenes?.revoke?.(view);
      return null;
    },
    executeCommand({ command }) {
      if (command === "studio.open") return { view: "studio.main" };
      throw httpError(404, "NOT_FOUND", "Unknown Studio command.");
    },
    handleRpc({ method, route, data = {}, viewInstanceId }) {
      const [action, id, extra] = String(route ?? "").split("/");
      return dispatchJson({
        method,
        action,
        id,
        extra,
        data,
        viewInstanceId,
        allowAgent: false,
      });
    },
    async drain({ deadlineMs = 30000 } = {}) {
      draining = true;
      const deadline = Date.now() + Math.max(0, Number(deadlineMs) || 0);
      try {
        while (isBusy()) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          const active = [];
          if (gen.isRunning()) active.push(gen.waitIdle());
          if (exports.status()?.stage === "rendering") active.push(exports.waitIdle());
          for (const task of activeUploads) active.push(task);
          if (active.length) {
            await Promise.race([
              Promise.allSettled(active),
              new Promise((resolve) => setTimeout(resolve, Math.min(remaining, 100))),
            ]);
          } else {
            await new Promise((resolve) => setTimeout(resolve, Math.min(remaining, 50)));
          }
        }
        return { busy: isBusy(), jobs: currentPendingJobs() };
      } finally {
        draining = false;
      }
    },
    async receive({ type, path, name }) {
      if (type !== "video/mp4") throw Error("Studio expects a video clip");
      return await trackUpload(async () => {
        const tmp = NodePath.join(root, NodeCrypto.randomUUID() + ".part");
        try {
          await NodeFS.promises.copyFile(
            path,
            tmp,
            NodeFS.constants.COPYFILE_EXCL | NodeFS.constants.COPYFILE_FICLONE,
          );
          return await add(tmp, name);
        } finally {
          await NodeFS.promises.rm(tmp, { force: true });
        }
      });
    },
    stop() {
      gen.stop();
      exports.stop();
    },
    async handle({ route, id, file, req, res, reply, read }) {
      if (req.method === "GET" || req.method === "HEAD") {
        if (req.method === "GET" && route === "state") {
          const result = await dispatchJson({
            method: "GET",
            action: "state",
            id,
            extra: file,
            allowAgent: false,
          });
          return reply(result);
        }
        if (
          route === "timeline-image" &&
          /^[a-f0-9-]{36}$/.test(id) &&
          /^(wave|[0-9]{1,12})$/.test(file)
        ) {
          const asset = assets().find((a) => a.id === id);
          if (!asset) return res.writeHead(404).end();
          const bytes = await images(asset, file);
          res.writeHead(200, {
            "Content-Type": file === "wave" ? "image/png" : "image/jpeg",
            "Content-Length": bytes.length,
            "Cache-Control": "private,max-age=3600",
          });
          if (req.method === "HEAD") return res.end();
          return res.end(bytes);
        }
        if (
          route === "media" &&
          /^[0-9a-f-]{36}$/.test(id) &&
          ["preview.mp4", "strip.jpg"].includes(file)
        )
          return media(req, res, NodePath.join(root, "media", id, file), file === "preview.mp4");
        return res.writeHead(404).end();
      }
      if (req.method !== "POST") return res.writeHead(405).end();
      if (route === "import" || route === "frame") {
        const mediaType = String(req.headers["content-type"] ?? "")
          .split(";")[0]
          .trim()
          .toLowerCase();
        const ext = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }[mediaType];
        const limit = route === "frame" ? MAX_FRAME : MAX_UPLOAD;
        const sizeError =
          route === "frame"
            ? "Choose a PNG, JPEG or WebP under 20 MB."
            : "Choose a file smaller than 512 MiB.";
        if (route === "frame" && !ext) throw Error("Choose a PNG, JPEG or WebP under 20 MB.");
        if (Number(req.headers["content-length"]) > limit)
          throw httpError(413, "TOO_LARGE", sizeError);
        const result = await trackUpload(async () => {
          const tmp = NodePath.join(root, NodeCrypto.randomUUID() + ".part");
          const abort = new AbortController();
          const onClose = () => {
            if (!res.writableEnded) abort.abort();
          };
          res.once("close", onClose);
          try {
            await NodeStreamPromises.pipeline(
              req,
              boundedStream(limit, sizeError),
              NodeFS.createWriteStream(tmp, { flags: "wx" }),
              { signal: abort.signal },
            );
            abort.signal.throwIfAborted();
            if (route === "frame") {
              if (NodeFS.statSync(tmp).size > MAX_FRAME)
                throw httpError(413, "TOO_LARGE", "Image is too large.");
              const codec = (
                await run(
                  "ffprobe",
                  [
                    "-v",
                    "error",
                    "-protocol_whitelist",
                    "file",
                    "-format_whitelist",
                    "jpeg_pipe,png_pipe,webp_pipe",
                    "-show_entries",
                    "stream=codec_name",
                    "-of",
                    "csv=p=0",
                    tmp,
                  ],
                  "",
                  5000,
                  abort.signal,
                ).catch(() => "")
              ).trim();
              if (codec !== { jpg: "mjpeg", png: "png", webp: "webp" }[ext])
                throw Error("Choose a readable JPEG, PNG or WebP image.");
              const key = digest(NodeFS.readFileSync(tmp)) + "." + ext;
              NodeFS.renameSync(tmp, NodePath.join(root, "frames", key));
              return { key };
            }
            return await add(tmp, decodeURIComponent(id).slice(0, 200));
          } finally {
            res.off("close", onClose);
            NodeFS.rmSync(tmp, { force: true });
          }
        });
        return reply(result);
      }

      const data = await read();
      try {
        const result = await dispatchJson({
          method: "POST",
          action: route,
          id,
          extra: file,
          data,
          allowAgent: !req.headers["x-t3e-worker"],
        });
        return reply(result);
      } catch (error) {
        if (error.status === 404) return res.writeHead(404).end();
        if (error.status)
          return reply(
            { error: error.message, code: error.code ?? "INVALID_REQUEST" },
            error.status,
          );
        throw error;
      }
    },
  };
}
