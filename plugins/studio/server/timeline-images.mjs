import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const execute = NodeUtil.promisify(NodeChildProcess.execFile);

function createPool(limit) {
  let active = 0;
  const queue = [];
  const next = () => {
    while (active < limit && queue.length) {
      const { fn, resolve, reject } = queue.shift();
      active++;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          active--;
          next();
        });
    }
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      next();
    });
}

export function timelineImages(root) {
  const cache = new Map();
  const cpus = NodeOS.availableParallelism?.() ?? 2;
  const thumbPool = createPool(Math.max(2, Math.min(4, cpus)));
  const wavePool = createPool(Math.max(1, Math.min(2, Math.floor(cpus / 2) || 1)));

  async function draw(asset, position) {
    const waveform = position === "wave";
    const at = Number(position) / 1000;
    if (!waveform && (!Number.isFinite(at) || at < 0 || at > asset.duration))
      throw Error("Invalid thumbnail time.");
    const mediaDir = NodePath.join(root, "media", asset.id);
    const waveFile = NodePath.join(mediaDir, "wave.png");
    if (waveform) {
      try {
        const cached = await NodeFSP.readFile(waveFile);
        if (cached.length) return cached;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    const preview = NodePath.join(mediaDir, "preview.mp4");
    const args = waveform
      ? [
          "-i",
          preview,
          "-filter_complex",
          "[0:a:0]aformat=channel_layouts=mono,aresample=8000,showwavespic=s=4096x40:colors=white:scale=sqrt:draw=full",
          "-c:v",
          "png",
        ]
      : [
          "-copyts",
          "-ss",
          String(Math.max(0, at - 0.35)),
          "-i",
          preview,
          "-an",
          "-vf",
          // Reverse before scaling so scale+crop only runs on the single selected output frame.
          `trim=end=${at + 0.1},select='lte(t,${at + 0.000001})',reverse,setpts=PTS-STARTPTS,scale=192:108:force_original_aspect_ratio=increase,crop=192:108`,
          "-c:v",
          "mjpeg",
          "-q:v",
          "4",
        ];
    const { stdout } = await execute(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-threads",
        "1",
        "-filter_threads",
        "1",
        ...args,
        "-frames:v",
        "1",
        "-threads",
        "1",
        "-f",
        "image2pipe",
        "pipe:1",
      ],
      { encoding: "buffer", timeout: 30000 },
    );
    if (!stdout.length) throw Error("No frame found.");
    if (waveform) {
      const tmp = NodePath.join(mediaDir, `.wave-${NodeCrypto.randomUUID()}.tmp`);
      await NodeFSP.writeFile(tmp, stdout)
        .then(() => NodeFSP.rename(tmp, waveFile))
        .catch(() => NodeFSP.rm(tmp, { force: true }).catch(() => {}));
    }
    return stdout;
  }
  return (asset, position) => {
    const key = asset.id + "/" + position;
    const existing = cache.get(key);
    if (existing) {
      // Refresh LRU order on cache hit.
      cache.delete(key);
      cache.set(key, existing);
      return existing;
    }
    const pool = position === "wave" ? wavePool : thumbPool;
    const task = pool(() => draw(asset, position));
    task.catch(() => {
      if (cache.get(key) === task) cache.delete(key);
    });
    if (cache.size >= 384) cache.delete(cache.keys().next().value);
    cache.set(key, task);
    return task;
  };
}
