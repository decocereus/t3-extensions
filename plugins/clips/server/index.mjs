import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  readdir,
  readFile,
  stat,
  writeFile,
  lstat,
} from "node:fs/promises";
import { createReadStream } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { download, copyVideo, maxSize } from "./download.mjs";

const execute = promisify(execFile);
const local = [
  "-protocol_whitelist",
  "file,pipe",
  "-format_whitelist",
  "mov,matroska,webm,avi,mpegts,mpeg,flv,ogg",
];
const validRun = /^[a-f0-9-]{36}$/;
const validClip = /^clip-[1-6]\.mp4$/;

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

export function settings({ start = 0, length = 15, count = 3 }) {
  if (
    !Number.isFinite(start) ||
    start < 0 ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > 6 ||
    !Number.isFinite(length) ||
    length < 1 ||
    length > 60
  )
    throw Error("Choose 1–6 clips of 1–60 seconds and a non-negative start time.");
  return { start, length, count };
}

export function shouldResume() {
  return false;
}

export function pendingJobs() {
  return [];
}

async function safeLstat(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function open({ project, deliver, fetchVideo = download, jobsChanged }) {
  const folder = join(project.path, "Clips");
  let job = null;
  let controller = null;
  let activeJob = null;
  let draining = false;
  const inFlightHandoffs = new Set();

  function currentPendingJobs() {
    if (!controller || !job) return [];
    return [
      {
        projectId: project.id,
        key: job.id,
        kind: "clip",
        status: job.stage.toLowerCase(),
        resumable: false,
        blocksLifecycle: true,
      },
    ];
  }
  function notifyJobs() {
    if (jobsChanged) void Promise.resolve(jobsChanged(currentPendingJobs())).catch(() => {});
  }
  const isBusy = () => Boolean(controller || inFlightHandoffs.size > 0);

  function ensureAcceptingWork() {
    if (draining) throw httpError(409, "EXTENSION_BUSY", "Clips is draining.");
  }

  async function checkFolder() {
    await mkdir(folder, { recursive: true });
    if (!(await lstat(folder)).isDirectory()) throw Error("Use a local Clips folder.");
  }
  const batchCache = new Map();
  async function readBatch(id) {
    const file = join(folder, id, "clips.json");
    let info;
    try {
      info = await stat(file, { bigint: true });
    } catch {
      batchCache.delete(id);
      return null;
    }
    const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
    const cached = batchCache.get(id);
    if (cached && cached.stamp === stamp) return cached.batch;
    try {
      const batch = JSON.parse(await readFile(file, "utf8"));
      const valid =
        batch.id === id &&
        Number.isFinite(batch.created) &&
        Array.isArray(batch.clips) &&
        batch.clips.every(
          (c) => validClip.test(c?.name) && Number.isFinite(c.start) && Number.isFinite(c.duration),
        )
          ? batch
          : null;
      batchCache.set(id, { stamp, batch: valid });
      return valid;
    } catch {
      batchCache.set(id, { stamp, batch: null });
      return null;
    }
  }
  async function list() {
    await checkFolder();
    const entries = (await readdir(folder, { withFileTypes: true })).filter(
      (item) => item.isDirectory() && validRun.test(item.name),
    );
    const seen = new Set(entries.map((item) => item.name));
    if (batchCache.size > seen.size) {
      for (const key of batchCache.keys()) if (!seen.has(key)) batchCache.delete(key);
    }
    const batches = (await Promise.all(entries.map((item) => readBatch(item.name)))).filter(
      Boolean,
    );
    return batches.sort((a, b) => b.created - a.created);
  }
  async function resolveClipFile(id, file) {
    if (!validRun.test(id) || !validClip.test(file)) return null;
    const folderStat = await safeLstat(folder);
    const runStat = await safeLstat(join(folder, id));
    if (!folderStat?.isDirectory() || !runStat?.isDirectory()) return null;
    const path = join(folder, id, file);
    const info = await safeLstat(path);
    if (!info?.isFile()) return null;
    return { path, info };
  }
  async function sendToStudio(id, file) {
    ensureAcceptingWork();
    const clip = await resolveClipFile(id, file);
    if (!clip) throw httpError(404, "NOT_FOUND", "Not found.");
    let resolveDone;
    const marker = new Promise((resolve) => {
      resolveDone = resolve;
    });
    inFlightHandoffs.add(marker);
    try {
      return await deliver("studio", { type: "video/mp4", path: clip.path, name: file });
    } finally {
      inFlightHandoffs.delete(marker);
      resolveDone();
    }
  }
  async function processVideo(input, params, signal) {
    ensureAcceptingWork();
    const { start, length, count } = settings(params);
    if (controller) throw Error("A clip job is already running in this project.");
    controller = new AbortController();
    const signals = [controller.signal, AbortSignal.timeout(600000)];
    if (signal) signals.push(signal);
    const deadline = AbortSignal.any(signals);
    const id = randomUUID();
    job = { id, stage: "Importing", completed: 0, count };
    let resolveJob;
    activeJob = new Promise((resolve) => {
      resolveJob = resolve;
    });
    notifyJobs();
    let temp;
    try {
      await checkFolder();
      temp = await mkdtemp(join(folder, ".work-"));
      const source = join(temp, "source");
      if (input) await copyVideo(input, source, deadline);
      else await fetchVideo(params.url, source, deadline);
      const { stdout } = await execute(
        "ffprobe",
        [
          "-v",
          "error",
          ...local,
          "-select_streams",
          "V:0",
          "-show_entries",
          "stream=codec_type,duration:format=duration",
          "-of",
          "json",
          source,
        ],
        { signal: deadline, timeout: 30000 },
      );
      const probe = JSON.parse(stdout);
      const duration = Number(probe.streams?.[0]?.duration ?? probe.format?.duration);
      if (!probe.streams?.length || !Number.isFinite(duration) || start >= duration)
        throw Error("Choose a playable video and a start time inside its duration.");
      job.stage = "Cutting";
      notifyJobs();
      const specs = [];
      for (let i = 0; i < count; i++) {
        const at = start + i * length;
        const seconds = Math.min(length, duration - at);
        if (seconds < 0.04) break;
        specs.push({ index: i, name: "clip-" + (i + 1) + ".mp4", at, seconds });
      }
      if (!specs.length) throw Error("There is no usable footage after this start time.");
      const cpus = availableParallelism?.() ?? 4;
      const workers = Math.min(specs.length, Math.max(1, Math.min(3, Math.floor(cpus / 2) || 1)));
      const perWorkerThreads = String(Math.max(2, Math.floor(cpus / workers)));
      const clips = new Array(specs.length);
      let cursor = 0;
      let completed = 0;
      const cutOne = async ({ index, name, at, seconds }) => {
        const path = join(temp, name);
        await execute(
          "ffmpeg",
          [
            "-nostdin",
            "-v",
            "error",
            ...local,
            "-ss",
            String(at),
            "-i",
            source,
            "-t",
            String(seconds),
            "-map",
            "0:V:0",
            "-map",
            "0:a:0?",
            "-vf",
            "scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-preset",
            "veryfast",
            "-threads",
            perWorkerThreads,
            "-c:a",
            "aac",
            "-movflags",
            "+faststart",
            path,
          ],
          { signal: deadline },
        );
        const check = await execute(
          "ffprobe",
          [
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=nb_frames",
            "-of",
            "csv=p=0",
            path,
          ],
          { signal: deadline },
        );
        if (!(Number(check.stdout) > 0)) throw Error("No video frames in this range.");
        clips[index] = { name, start: at, duration: seconds };
        completed++;
        job.completed = completed;
      };
      await Promise.all(
        Array.from({ length: workers }, async () => {
          while (cursor < specs.length) {
            const spec = specs[cursor++];
            await cutOne(spec);
          }
        }),
      );
      await rm(source);
      const result = { id, created: Date.now(), clips };
      await writeFile(join(temp, "clips.json"), JSON.stringify(result, null, 2) + "\n", {
        flag: "wx",
      });
      deadline.throwIfAborted();
      await rename(temp, join(folder, id));
      temp = undefined;
      return result;
    } catch (error) {
      if (deadline.aborted) throw Error("Clipping cancelled or timed out.", { cause: error });
      if (error.status) throw error;
      if (error.code || error.stderr)
        throw Error(
          "Could not read this video. Check the file and that FFmpeg and FFprobe are available.",
          { cause: error },
        );
      throw error;
    } finally {
      try {
        if (temp) await rm(temp, { recursive: true, force: true });
      } finally {
        controller = null;
        job = null;
        activeJob = null;
        resolveJob();
        notifyJobs();
      }
    }
  }
  return {
    busy: isBusy,
    pendingJobs: currentPendingJobs,
    stop: () => controller?.abort(),
    disposeView() {
      return null;
    },
    executeCommand({ command }) {
      if (command === "clips.open") return { view: "clips.main" };
      throw httpError(404, "NOT_FOUND", "Unknown Clips command.");
    },
    async handleRpc({ method, route, data = {} }) {
      const [action, id, file, extra] = String(route ?? "").split("/");
      if (extra !== undefined) throw httpError(404, "NOT_FOUND", "Not found.");
      if (method === "GET" && action === "state" && id === undefined)
        return { folder, job, batches: await list() };
      if (method === "POST" && action === "to-studio") return await sendToStudio(id, file);
      if (method === "POST" && action === "cancel" && file === undefined) {
        if (job && id === job.id) {
          controller.abort();
          return {};
        }
        throw httpError(404, "NOT_FOUND", "Not found.");
      }
      if (method === "POST" && action === "url" && id === undefined)
        return await processVideo(null, data);
      throw httpError(404, "NOT_FOUND", "Not found.");
    },
    async drain({ deadlineMs = 30000 } = {}) {
      draining = true;
      const deadline = Date.now() + Math.max(0, Number(deadlineMs) || 0);
      try {
        while (isBusy()) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          const active = [];
          if (activeJob) active.push(activeJob);
          for (const task of inFlightHandoffs) active.push(task);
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
    async handle({ req, res, reply, route, id, file, read }) {
      if (req.method === "GET" && route === "state")
        return reply({ folder, job, batches: await list() });
      const send = req.method === "POST" && route === "to-studio";
      const readVideo = (req.method === "GET" || req.method === "HEAD") && route === "video";
      if ((send || readVideo) && validRun.test(id) && validClip.test(file)) {
        if (send) {
          try {
            return reply(await sendToStudio(id, file));
          } catch (error) {
            if (error.status === 404) return res.writeHead(404).end();
            if (error.status)
              return reply(
                { error: error.message, code: error.code ?? "INVALID_REQUEST" },
                error.status,
              );
            throw error;
          }
        }
        const clip = await resolveClipFile(id, file);
        if (!clip) return res.writeHead(404).end();
        const { path, info } = clip;
        const size = info.size;
        const range = parseByteRange(req.headers.range, size);
        if (range === false)
          return res
            .writeHead(416, { "Content-Range": "bytes */" + size, "Accept-Ranges": "bytes" })
            .end();
        const bounds = range ?? { start: 0, end: Math.max(0, size - 1) };
        const length = range ? bounds.end - bounds.start + 1 : size;
        const headers = {
          "Content-Type": "video/mp4",
          "Content-Length": length,
          "Accept-Ranges": "bytes",
          "Cache-Control": "private, max-age=3600",
          ...(range ? { "Content-Range": `bytes ${bounds.start}-${bounds.end}/${size}` } : {}),
        };
        res.writeHead(range ? 206 : 200, headers);
        if (req.method === "HEAD" || req.t3HeadOnly || length === 0) return res.end();
        const stream = createReadStream(path, { start: bounds.start, end: bounds.end });
        res.on("close", () => stream.destroy());
        stream.on("error", () => res.destroy());
        return stream.pipe(res);
      }
      if (req.method === "POST" && route === "cancel" && job && id === job.id) {
        controller.abort();
        return reply({});
      }
      if (req.method === "POST" && ["upload", "url"].includes(route)) {
        if (route === "upload" && Number(req.headers["content-length"]) > maxSize)
          throw httpError(413, "TOO_LARGE", "Choose a video smaller than 512 MiB.");
        const params = route === "url" ? await read() : JSON.parse(decodeURIComponent(id));
        const abort = new AbortController();
        res.once("close", () => {
          if (!res.writableEnded) abort.abort();
        });
        return reply(await processVideo(route === "upload" ? req : null, params, abort.signal));
      }
      res.writeHead(404).end();
    },
  };
}
