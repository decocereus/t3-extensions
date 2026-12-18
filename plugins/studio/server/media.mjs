import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeFSP from "node:fs/promises";
import { frames, validate } from "../shared/model.ts";

const encodeThreads = String(Math.min(8, Math.max(4, NodeOS.availableParallelism?.() ?? 4)));

export function run(tool, args, input = "", timeout = 3600000, signal, onOutput) {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(tool, args, {
      timeout,
      signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "",
      err = "";
    child.stdout.on("data", (chunk) => {
      out = (out + chunk).slice(-65536);
      onOutput?.(chunk.toString());
    });
    child.stderr.on("data", (chunk) => {
      err = (err + chunk).slice(-4096);
    });
    child.on("error", reject);
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.on("close", (code) =>
      code === 0 ? resolve(out) : reject(Error(err.trim() || out.trim() || tool + " stopped")),
    );
  });
}
const local = [
  "-protocol_whitelist",
  "file,pipe",
  "-format_whitelist",
  "mov,matroska,webm,avi,mpegts,mpeg,flv,ogg,wav,mp3,flac,aac,aiff,png_pipe,jpeg_pipe,webp_pipe",
];
const ffmpeg = (...args) => run("ffmpeg", ["-nostdin", "-v", "error", ...args]);
export async function ingest(root, file, name, id = NodeCrypto.randomUUID()) {
  const dir = NodePath.join(root, "media", id);
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("Invalid media identifier.");
  await NodeFSP.mkdir(NodePath.join(root, "media"), { recursive: true });
  await NodeFSP.mkdir(dir);
  const original = NodePath.join(dir, "source");
  try {
    await NodeFSP.rename(file, original);
    const info = JSON.parse(
      await run("ffprobe", [
        "-v",
        "error",
        ...local,
        "-show_entries",
        "stream=codec_type,width,height,duration:stream_disposition=attached_pic:stream_side_data=rotation:format=duration,format_name",
        "-of",
        "json",
        original,
      ]),
    );
    const video = info.streams.find(
      (s) => s.codec_type === "video" && !s.disposition?.attached_pic,
    );
    const audioStream = info.streams.find((s) => s.codec_type === "audio");
    if (!video && audioStream) {
      const duration =
        Math.floor(Number(audioStream.duration ?? info.format.duration) * 1000) / 1000;
      if (!Number.isFinite(duration) || duration < 0.04)
        throw Error("Choose an audio file with a readable duration.");
      await ffmpeg(
        ...local,
        "-i",
        original,
        "-map",
        "0:a:0",
        "-c:a",
        "aac",
        "-ac",
        "2",
        "-ar",
        "48000",
        "-movflags",
        "+faststart",
        NodePath.join(dir, "preview.mp4"),
      );
      return { id, name, duration, width: 0, height: 0, kind: "audio", audio: true };
    }
    const still = ["png_pipe", "jpeg_pipe", "webp_pipe"].includes(info.format.format_name);
    const duration = still
      ? 30
      : Math.floor(Number(video?.duration ?? info.format.duration) * 1000) / 1000;
    if (!video || !Number.isFinite(duration) || duration < 0.04)
      throw Error("Choose a video with a readable duration.");
    const audio = info.streams.some((s) => s.codec_type === "audio");
    const previewPath = NodePath.join(dir, "preview.mp4");
    const stripPath = NodePath.join(dir, "strip.jpg");
    if (still) {
      await Promise.all([
        ffmpeg(
          ...local,
          "-i",
          original,
          "-map",
          "0:V:0",
          "-vf",
          "scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1,tpad=stop_mode=clone:stop_duration=30,fps=5,trim=duration=30",
          "-c:v",
          "libx264",
          "-threads",
          encodeThreads,
          "-pix_fmt",
          "yuv420p",
          "-crf",
          "20",
          "-preset",
          "veryfast",
          "-movflags",
          "+faststart",
          previewPath,
        ),
        ffmpeg(
          ...local,
          "-i",
          original,
          "-map",
          "0:V:0",
          "-vf",
          "scale=160:90:force_original_aspect_ratio=increase,crop=160:90,tpad=stop=7:stop_mode=clone,tile=8x1",
          "-frames:v",
          "1",
          "-q:v",
          "3",
          stripPath,
        ),
      ]);
    } else {
      // Single-pass ingest: encode preview.mp4 and extract strip.jpg from the same decoded stream.
      await ffmpeg(
        ...local,
        "-i",
        original,
        "-filter_complex",
        `[0:V:0]scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1,split=2[prev][thumb];[thumb]fps=${8 / duration}:round=up,scale=160:90:force_original_aspect_ratio=increase,crop=160:90,tpad=stop=8:stop_mode=clone,tile=8x1[strip]`,
        "-map",
        "[prev]",
        "-map",
        "0:a:0?",
        "-c:v",
        "libx264",
        "-threads",
        encodeThreads,
        "-pix_fmt",
        "yuv420p",
        "-crf",
        "20",
        "-preset",
        "veryfast",
        "-c:a",
        "aac",
        "-movflags",
        "+faststart",
        previewPath,
        "-map",
        "[strip]",
        "-frames:v",
        "1",
        "-q:v",
        "3",
        stripPath,
      );
    }
    const swap = video.side_data_list?.some((side) => Math.abs(side.rotation) % 180 === 90);
    return {
      id,
      name,
      duration,
      kind: still ? "image" : "video",
      width: swap ? video.height : video.width,
      height: swap ? video.width : video.height,
      audio,
    };
  } catch (error) {
    // A failed preview must not delete the only local copy of a provider download.
    if (file.startsWith(NodePath.join(root, "generations") + NodePath.sep)) {
      await NodeFSP.rename(original, file).catch((e) => {
        if (e.code !== "ENOENT") throw e;
      });
    }
    await NodeFSP.rm(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function render(root, cut, assets, options = {}) {
  // A range can begin or end a few samples inside an otherwise valid shot.
  validate(cut, assets, 1e-8);
  if (!cut.clips.length) throw Error("Add footage before exporting.");
  const {
    size = 1080,
    fps = "30",
    quality = "high",
    name: title = "Studio",
    sound = true,
  } = options.settings ?? {};
  if (
    ![720, 1080].includes(size) ||
    !["24000/1001", "24", "25", "30", "60"].includes(fps) ||
    !["high", "balanced", "small"].includes(quality) ||
    typeof sound !== "boolean" ||
    typeof title !== "string" ||
    /[\\/\x00-\x1f]/.test(title) ||
    title.length > 60
  )
    throw Error("Check export settings and file name.");
  const rate = fps === "24000/1001" ? 24000 / 1001 : Number(fps);
  const crf = { high: "18", balanced: "23", small: "27" }[quality];
  const [w, h] = frames[cut.ratio].map((n) => (n * size) / 1080);
  const folder = NodePath.join(root, "exports");
  await NodeFSP.mkdir(folder, { recursive: true });
  const name =
    (title.trim().replace(/\.mp4$/i, "") || "Studio") +
    "-" +
    new Date().toISOString().replaceAll(":", "-") +
    "-" +
    NodeCrypto.randomUUID().slice(0, 6);
  const tmp = NodePath.join(folder, "." + name + ".mp4");
  const dest = NodePath.join(folder, name + ".mp4");
  // Adjacent unchanged source ranges need only one decoder, even after a long series of splits.
  const spans = [];
  for (const clip of cut.clips) {
    const previous = spans.at(-1);
    if (previous && previous.asset === clip.asset && previous.end === clip.start) {
      previous.end = clip.end;
      const gain = previous.gains.at(-1);
      if (gain.volume === clip.volume) gain.end = clip.end;
      else previous.gains.push({ end: clip.end, volume: clip.volume });
    } else spans.push({ ...clip, gains: [{ end: clip.end, volume: clip.volume }] });
  }
  const inputs = [],
    filters = [],
    video = [],
    audio = [];
  const assetMap = new Map(assets.map((item) => [item.id, item]));
  const decoderThreads = spans.length > 8 ? "1" : "2";
  let elapsed = 0;
  for (const [i, c] of spans.entries()) {
    const a = assetMap.get(c.asset);
    const base = elapsed;
    const until = elapsed + (c.end - c.start);
    // Round cumulative boundaries. Independent rounding and joint A/V concat pad every cut.
    const count = Math.round(until * rate + 1e-8) - Math.round(elapsed * rate + 1e-8);
    const samples = Math.round(until * 48000) - Math.round(elapsed * 48000);
    elapsed = until;
    const pre = Math.min(c.start, 0.5);
    const length = c.end - c.start;
    if (a.kind === "image")
      inputs.push(...local, "-i", NodePath.join(root, "media", a.id, "source"));
    else
      inputs.push(
        ...local,
        "-threads",
        decoderThreads,
        "-ss",
        String(c.start - pre),
        "-t",
        String(length + pre + 0.1),
        "-i",
        NodePath.join(root, "media", a.id, "source"),
      );
    const timing =
      a.kind === "image"
        ? "setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=" + (length + 1)
        : `settb=1/720000,trim=end_pts=${Math.round(c.end * 720000)},tpad=stop_mode=clone:stop_duration=1,trim=start_pts=${Math.round(c.start * 720000)},setpts=PTS-STARTPTS`;
    // Cut in source time before resetting the origin. Pad the last in-range frame for sub-frame tails.
    if (count > 0)
      filters.push(
        `[${i}:V:0]${timing},fps=${fps}:start_time=0:round=near,trim=end_frame=${count},scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,format=yuv420p[v${i}]`,
      );
    if (count > 0) video.push(`[v${i}]`);
    if (samples <= 0) continue;
    // Gain changes split audio only. A gain-only edit must preserve every decoded video frame.
    const source = a.audio
      ? `[${i}:a:0]aresample=48000:async=1:first_pts=${Math.round(c.start * 48000)},aformat=channel_layouts=stereo,apad`
      : "anullsrc=r=48000:cl=stereo";
    const gains = [];
    let cursor = 0;
    for (const g of c.gains) {
      const end = Math.round((base + (g.end - c.start)) * 48000) - Math.round(base * 48000);
      if (end > cursor) gains.push({ end, volume: g.volume });
      cursor = end;
    }
    const audioStream = `${source},atrim=end_sample=${samples},asetpts=N/SR/TB`;
    if (gains.length === 1) {
      filters.push(`${audioStream},volume=${gains[0].volume}[a${i}]`);
      audio.push(`[a${i}]`);
    } else {
      const split = gains
        .slice(0, -1)
        .map((g) => g.end)
        .join("|");
      filters.push(
        `${audioStream},asegment=samples=${split}` + gains.map((_, j) => `[s${i}_${j}]`).join(""),
      );
      gains.forEach((g, j) => {
        filters.push(`[s${i}_${j}]asetpts=N/SR/TB,volume=${g.volume}[a${i}_${j}]`);
        audio.push(`[a${i}_${j}]`);
      });
    }
  }
  const tracks = (cut.soundtracks ?? []).filter((t) => t.offset < elapsed && t.volume > 0);
  filters.push(
    video.join("") + `concat=n=${video.length}:v=1:a=0,setpts=N/((${fps})*TB)[v]`,
    audio.join("") + `concat=n=${audio.length}:v=0:a=1,asetpts=N/SR/TB[original]`,
  );
  const mixes = ["[original]"];
  for (const [i, t] of tracks.entries()) {
    inputs.push(
      ...local,
      "-threads",
      "1",
      "-ss",
      String(t.start),
      "-t",
      String(Math.min(t.end - t.start, elapsed - t.offset)),
      "-i",
      NodePath.join(root, "media", t.asset, "source"),
    );
    filters.push(
      `[${spans.length + i}:a:0]asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,volume=${t.volume},adelay=${Math.round(t.offset * 48000)}S:all=1[m${i}]`,
    );
    mixes.push(`[m${i}]`);
  }
  const mix = mixes.length > 1 ? `amix=inputs=${mixes.length}:duration=first:normalize=0` : "anull";
  filters.push(mixes.join("") + mix + (sound ? "[a]" : ",anullsink"));
  try {
    let buffer = "";
    await run(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-progress",
        "pipe:1",
        "-nostats",
        "-copyts",
        "-start_at_zero",
        ...inputs,
        "-filter_complex_threads",
        encodeThreads,
        "-filter_complex",
        filters.join(";"),
        "-map",
        "[v]",
        ...(sound ? ["-map", "[a]"] : ["-an"]),
        "-c:v",
        "libx264",
        "-threads",
        encodeThreads,
        "-preset",
        "veryfast",
        "-crf",
        crf,
        "-c:a",
        "aac",
        "-movflags",
        "+faststart",
        tmp,
      ],
      "",
      3600000,
      options.signal,
      (chunk) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop();
        for (const line of lines)
          if (line.startsWith("out_time_us=")) {
            const seconds = Number(line.slice(12)) / 1e6;
            if (Number.isFinite(seconds))
              options.progress?.(Math.max(0, Math.min(99, Math.floor((100 * seconds) / elapsed))));
          }
      },
    );
    options.signal?.throwIfAborted();
    await NodeFSP.rename(tmp, dest);
    return dest;
  } finally {
    await NodeFSP.rm(tmp, { force: true });
  }
}

export function exportManager(root, onChange) {
  let status = null,
    controller,
    activeDone = null;
  function launch(cut, assets, settings) {
    if (status?.stage === "rendering") throw Error("An export is already running.");
    const job = { id: NodeCrypto.randomUUID(), stage: "rendering", percent: 0 };
    status = job;
    controller = new AbortController();
    const { signal } = controller;
    onChange?.();
    const done = render(root, cut, assets, {
      settings,
      signal,
      progress: (percent) => {
        job.percent = percent;
      },
    }).then(
      (path) => {
        Object.assign(job, { stage: "complete", percent: 100, path });
        onChange?.();
        return path;
      },
      (error) => {
        Object.assign(
          job,
          signal.aborted ? { stage: "cancelled" } : { stage: "failed", error: error.message },
        );
        onChange?.();
        throw error;
      },
    );
    const settled = done.catch(() => {});
    activeDone = settled;
    void settled.finally(() => {
      if (activeDone === settled) activeDone = null;
    });
    return { job, done };
  }
  return {
    status: () => status,
    waitIdle: () => activeDone ?? Promise.resolve(),
    async run(cut, assets) {
      return launch(cut, assets).done;
    },
    begin(cut, assets, settings) {
      const { job, done } = launch(cut, assets, settings);
      void done.catch(() => {});
      return job;
    },
    cancel(id) {
      if (!status || status.stage !== "rendering" || id !== status.id)
        throw Error("This export is no longer active.");
      controller.abort();
    },
    stop() {
      controller?.abort();
    },
  };
}
