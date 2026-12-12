import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

const execute = NodeUtil.promisify(NodeChildProcess.execFile);
export function timelineImages(root) {
  const cache = new Map();
  const workers = [Promise.resolve(), Promise.resolve()];
  let index = 0;
  async function draw(asset, position) {
    const waveform = position === "wave";
    const at = Number(position) / 1000;
    if (!waveform && (!Number.isFinite(at) || at < 0 || at > asset.duration))
      throw Error("Invalid thumbnail time.");
    const preview = NodePath.join(root, "media", asset.id, "preview.mp4");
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
          `trim=end=${at + 0.1},select='lte(t,${at + 0.000001})',scale=192:108:force_original_aspect_ratio=increase,crop=192:108,reverse,setpts=PTS-STARTPTS`,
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
    return stdout;
  }
  return (asset, position) => {
    const key = asset.id + "/" + position;
    if (!cache.has(key)) {
      const slot = index++ % workers.length;
      const task = workers[slot].then(() => draw(asset, position));
      workers[slot] = task.catch(() => cache.delete(key));
      if (cache.size >= 384) cache.delete(cache.keys().next().value);
      cache.set(key, task);
    }
    return cache.get(key);
  };
}
