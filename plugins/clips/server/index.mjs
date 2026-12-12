import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rename, rm, readdir, readFile, writeFile, lstat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { download, copyVideo } from "./download.mjs";

const execute = promisify(execFile);
const local = [
  "-protocol_whitelist",
  "file,pipe",
  "-format_whitelist",
  "mov,matroska,webm,avi,mpegts,mpeg,flv,ogg",
];
const validRun = /^[a-f0-9-]{36}$/;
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

export function open({ project, deliver, fetchVideo = download }) {
  const folder = join(project.path, "Clips");
  let job = null;
  let controller;
  async function checkFolder() {
    await mkdir(folder, { recursive: true });
    if (!(await lstat(folder)).isDirectory()) throw Error("Use a local Clips folder.");
  }
  async function list() {
    await checkFolder();
    const batches = [];
    for (const item of await readdir(folder, { withFileTypes: true })) {
      if (!item.isDirectory() || !validRun.test(item.name)) continue;
      try {
        const batch = JSON.parse(await readFile(join(folder, item.name, "clips.json"), "utf8"));
        if (
          batch.id === item.name &&
          Number.isFinite(batch.created) &&
          Array.isArray(batch.clips) &&
          batch.clips.every(
            (c) =>
              /^clip-[1-6]\.mp4$/.test(c?.name) &&
              Number.isFinite(c.start) &&
              Number.isFinite(c.duration),
          )
        )
          batches.push(batch);
      } catch {
        continue;
      }
    }
    return batches.sort((a, b) => b.created - a.created);
  }
  async function processVideo(input, params, signal) {
    const { start, length, count } = settings(params);
    if (controller) throw Error("A clip job is already running in this project.");
    controller = new AbortController();
    const deadline = AbortSignal.any([controller.signal, AbortSignal.timeout(600000), signal]);
    const id = randomUUID();
    job = { id, stage: "Importing", completed: 0, count };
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
      const clips = [];
      for (let i = 0; i < count; i++) {
        const at = start + i * length;
        const seconds = Math.min(length, duration - at);
        if (seconds < 0.04) break;
        const name = "clip-" + (i + 1) + ".mp4";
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
            "4",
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
        clips.push({ name, start: at, duration: seconds });
        job.completed = clips.length;
      }
      if (!clips.length) throw Error("There is no usable footage after this start time.");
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
      if (deadline.aborted) throw Error("Clipping cancelled or timed out.");
      if (error.code || error.stderr)
        throw Error(
          "Could not read this video. Check the file and that FFmpeg and FFprobe are available.",
        );
      throw error;
    } finally {
      try {
        if (temp) await rm(temp, { recursive: true, force: true });
      } finally {
        controller = null;
        job = null;
      }
    }
  }
  return {
    busy: () => !!controller,
    stop: () => controller?.abort(),
    async handle({ req, res, reply, route, id, file, read }) {
      if (req.method === "GET" && route === "state")
        return reply({ folder, job, batches: await list() });
      const send = req.method === "POST" && route === "to-studio";
      if (
        (send || (req.method === "GET" && route === "video")) &&
        validRun.test(id) &&
        /^clip-[1-6]\.mp4$/.test(file)
      ) {
        const path = join(folder, id, file);
        if (!(await lstat(folder)).isDirectory() || !(await lstat(join(folder, id))).isDirectory())
          return res.writeHead(404).end();
        const info = await lstat(path);
        if (!info.isFile()) return res.writeHead(404).end();
        if (send) return reply(await deliver("studio", { type: "video/mp4", path, name: file }));
        const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
        const start = Number(range?.[1] || 0),
          end = Math.min(info.size - 1, Number(range?.[2] || info.size - 1));
        if (start > end) return res.writeHead(416).end();
        if (range) res.setHeader("Content-Range", `bytes ${start}-${end}/${info.size}`);
        res.writeHead(range ? 206 : 200, {
          "Content-Type": "video/mp4",
          "Content-Length": end - start + 1,
          "Accept-Ranges": "bytes",
        });
        const stream = createReadStream(path, { start, end });
        res.on("close", () => stream.destroy());
        stream.on("error", () => res.destroy());
        return stream.pipe(res);
      }
      if (req.method === "POST" && route === "cancel" && job && id === job.id) {
        controller.abort();
        return reply({});
      }
      if (req.method === "POST" && ["upload", "url"].includes(route)) {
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
