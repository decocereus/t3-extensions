import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { frames, layout, validate } from "../apps/web/src/studio/model.ts";
import { run, render } from "./media.mjs";

async function frame(root, state, seconds) {
  const { clips, total } = layout(state.cut);
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > total || !clips.length)
    throw Error("Choose a time within this cut.");
  const c = clips.find((clip) => seconds < clip.until) ?? clips.at(-1);
  // The frame on screen is the last timestamp at or before the playhead. A forward seek can cross the exclusive out point.
  const at = Math.max(c.start, Math.min(c.end - 0.00001, c.start + seconds - c.offset));
  const [width, height] = frames[state.cut.ratio].map((v) => Math.round(v / 2));
  const path = NodePath.join(root, NodeCrypto.randomUUID() + ".jpg");
  try {
    await run(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-copyts",
        "-ss",
        String(Math.max(0, at - 0.5)),
        "-i",
        NodePath.join(root, "media", c.asset, "preview.mp4"),
        "-vf",
        `trim=end=${at + 0.2},select='lte(t,${at + 0.000001})',reverse,setpts=PTS-STARTPTS,scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,
        "-frames:v",
        "1",
        "-q:v",
        "3",
        path,
      ],
      "",
      15000,
    );
    return (await NodeFSP.readFile(path)).toString("base64");
  } finally {
    await NodeFSP.rm(path, { force: true });
  }
}

export function sceneBridge(root, snapshot, save, exports) {
  const shares = new Map();
  const commands = new Map();
  function revoke(view) {
    for (const [key, share] of shares) if (share.view === view) shares.delete(key);
    commands.delete(view);
  }
  function pending(view, revision) {
    const queue = (commands.get(view) ?? []).filter(
      (item) => item.expires > Date.now() && (!revision || item.revision === revision),
    );
    if (queue.length) commands.set(view, queue);
    else commands.delete(view);
    return queue;
  }
  function command(view, revision) {
    return pending(view, revision)[0];
  }
  function enqueue(view, action, seconds, revision) {
    const queue = pending(view, revision);
    if (queue.length >= 16) throw Error("Playback queue full. Wait for the panel to catch up.");
    queue.push({
      action,
      seconds,
      id: NodeCrypto.randomUUID(),
      revision,
      expires: Date.now() + 30000,
    });
    commands.set(view, queue);
  }
  function context(s, selection) {
    const { clips, total } = layout(s.cut);
    const clip = clips[selection.index];
    return {
      revision: s.revision,
      ratio: s.cut.ratio,
      total,
      shot: clip.index + 1,
      clip,
      asset: s.assets.find((a) => a.id === clip.asset),
      playhead: selection.time,
      sourceTime: Math.min(clip.end, clip.start + selection.time - clip.offset),
      previous: clips[clip.index - 1],
      next: clips[clip.index + 1],
    };
  }
  return {
    command,
    revoke,
    has: (scene) => shares.has(scene),
    ack(view, id) {
      const queue = pending(view);
      if (queue[0]?.id === id) queue.shift();
      return queue.length;
    },
    async share(input) {
      const { view, time, revision } = input;
      const s = snapshot();
      const { clips, total } = layout(s.cut);
      if (
        s.revision !== revision ||
        !Number.isFinite(time) ||
        time < 0 ||
        time > total ||
        !clips.length ||
        !/^[\da-f-]{36}$/.test(view)
      )
        throw Error("Choose a clip on the current timeline.");
      const index = (clips.find((c) => time < c.until) ?? clips.at(-1)).index;
      const image = await frame(root, s, time);
      if (snapshot().revision !== revision)
        throw Error("The timeline changed. Select the scene again.");
      const scene = NodeCrypto.randomBytes(16).toString("hex");
      const selection = { view, time, index, revision, expires: Date.now() + 3600000 };
      for (const [id, item] of shares) if (item.expires < Date.now()) shares.delete(id);
      if (shares.size >= 64) shares.delete(shares.keys().next().value);
      shares.set(scene, selection);
      return { scene, image, ...context(s, selection) };
    },
    async invoke({ tool, scene, seconds, action, start, end, volume, operations, from, to }) {
      const selection = shares.get(scene);
      if (!selection || Date.now() > selection.expires)
        throw Error("Use Ask agent in Studio to share this scene again.");
      const s = snapshot();
      if (selection.revision !== s.revision)
        throw Error("This cut changed. Use Ask agent again to target the new cut.");
      const info = context(s, selection);
      if (tool === "studio_timeline")
        return {
          revision: s.revision,
          ratio: s.cut.ratio,
          total: info.total,
          selected: info.shot,
          assets: s.assets,
          soundtracks: s.cut.soundtracks ?? [],
          clips: layout(s.cut).clips.map(({ index, ...clip }) => ({ shot: index + 1, ...clip })),
        };
      if (tool === "studio_scene") return info;
      if (tool === "studio_frame")
        return { image: await frame(root, s, seconds ?? selection.time) };
      if (tool === "studio_export") {
        const segment =
          from === undefined && to === undefined
            ? s.cut
            : range(s.cut, from ?? 0, to ?? info.total);
        return {
          path: await (exports ? exports.run(segment, s.assets) : render(root, segment, s.assets)),
        };
      }
      if (tool === "studio_edit" || tool === "studio_batch" || tool === "studio_undo") {
        let target = selection.index;
        const previous = {
          cut: structuredClone(s.cut),
          index: selection.index,
          time: selection.time,
        };
        if (tool === "studio_undo") {
          if (!selection.undo) throw Error("There is no edit to undo for this scene.");
          s.cut = selection.undo.cut;
          target = selection.undo.index;
        } else if (tool === "studio_batch") {
          target = applyOperations(s.cut, operations, target, s.assets);
        } else {
          if ([start, end, volume].every((v) => v === undefined))
            throw Error("Provide a source start, end or volume.");
          const clip = s.cut.clips[target];
          if (start !== undefined) clip.start = start;
          if (end !== undefined) clip.end = end;
          if (volume !== undefined) clip.volume = volume;
        }
        validate(s.cut, s.assets);
        if (JSON.stringify(previous.cut) === JSON.stringify(s.cut)) return info;
        save("timeline.json", s.cut);
        const edited = snapshot();
        const next = layout(edited.cut).clips[target];
        selection.time =
          tool === "studio_undo"
            ? selection.undo.time
            : next.offset +
              (tool === "studio_edit"
                ? Math.max(0, Math.min(next.end - next.start - 0.001, info.sourceTime - next.start))
                : 0);
        selection.undo = tool === "studio_undo" ? undefined : previous;
        selection.index = target;
        selection.revision = edited.revision;
        enqueue(selection.view, "seek", selection.time, edited.revision);
        return context(edited, selection);
      }
      if (tool === "studio_transport") {
        if (
          !["play", "pause", "seek"].includes(action) ||
          (action === "seek" && (!Number.isFinite(seconds) || seconds < 0 || seconds > info.total))
        )
          throw Error("Choose play, pause or seek to a valid timeline second.");
        enqueue(selection.view, action, action === "seek" ? seconds : undefined, s.revision);
        return { queued: action, seconds: action === "seek" ? seconds : undefined };
      }
      throw Error("Unknown Studio action.");
    },
  };
}

function range(cut, from, to) {
  const { clips, total } = layout(cut);
  if (
    ![from, to].every(Number.isFinite) ||
    from < 0 ||
    to > total + 0.000001 ||
    to - from < 0.03999
  )
    throw Error("Choose an export range within the current cut.");
  return {
    ratio: cut.ratio,
    soundtracks: (cut.soundtracks ?? []).flatMap((t) => {
      const start = Math.max(from, t.offset),
        end = Math.min(to, t.offset + t.end - t.start);
      return end - start > 1e-8
        ? [
            {
              ...t,
              offset: start - from,
              start: t.start + (start - t.offset),
              end: Math.min(t.end, t.start + (end - t.offset)),
            },
          ]
        : [];
    }),
    clips: clips
      .filter((c) => c.until > from + 1e-8 && c.offset < to - 1e-8)
      .map((c) => ({
        ...cut.clips[c.index],
        start: c.start + Math.max(0, from - c.offset),
        end: c.end - Math.max(0, c.until - to),
      })),
  };
}
function applyOperations(cut, operations, target, assets) {
  if (!Array.isArray(operations) || operations.length < 1 || operations.length > 400)
    throw Error("Provide 1–400 operations.");
  const list = cut.clips;
  for (const op of operations) {
    const index = op.shot === undefined ? target : op.shot - 1;
    if ((op.shot !== undefined && !Number.isInteger(op.shot)) || !list[index])
      throw Error("Invalid shot number.");
    const clip = list[index];
    target = index;
    switch (op.action) {
      case "split":
        if (!Number.isFinite(op.at)) throw Error("Split requires source seconds.");
        list.splice(index, 1, { ...clip, end: op.at }, { ...clip, start: op.at });
        target++;
        break;
      case "duplicate":
        list.splice(index + 1, 0, { ...clip });
        target++;
        break;
      case "remove":
        if (list.length === 1) throw Error("Keep at least one shot.");
        list.splice(index, 1);
        target = Math.min(index, list.length - 1);
        break;
      case "move":
        if (!Number.isInteger(op.to) || !list[op.to - 1]) throw Error("Invalid destination shot.");
        target = op.to - 1;
        list.splice(target, 0, ...list.splice(index, 1));
        break;
      case "replace": {
        const asset = assets.find((a) => a.id === op.asset);
        if (!asset) throw Error("Unknown replacement asset.");
        list[index] = { asset: asset.id, start: 0, end: asset.duration, volume: clip.volume };
        break;
      }
      case "adjust":
        if ([op.start, op.end, op.volume].every((x) => x === undefined))
          throw Error("Provide start, end or volume.");
        for (const key of ["start", "end", "volume"])
          if (op[key] !== undefined) clip[key] = op[key];
        break;
      default:
        throw Error("Unknown clip operation.");
    }
    validate(cut, assets);
  }
  return target;
}
