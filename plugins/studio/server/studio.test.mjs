import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeEvents from "node:events";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeFSP from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { generator, request } from "./generate.mjs";
import { open as openStudio, shouldResume, pendingJobs } from "./index.mjs";
import { start as startHost } from "../../../host/server.mjs";
import { loadPlugins, readManifest, readTools } from "../../../host/registry.mjs";
const studio = await loadPlugins(["studio"]);
const start = (root, connection, provider, { mcpApproved = false } = {}) => {
  const enabled = new Map(studio);
  if (mcpApproved) enabled.set("studio", { ...studio.get("studio"), mcpApproved: true });
  return startHost(root, connection, provider, enabled);
};
import { run, ingest, render } from "./media.mjs";
const spec = {
  model: "seedance-2.5",
  prompt: "A misty valley",
  ratio: "16:9",
  duration: 6,
  resolution: "720p",
};
async function temp(t) {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "studio-test-"));
  t.after(() => NodeFSP.rm(dir, { recursive: true, force: true }));
  return dir;
}
NodeTest.test("Models constrain durations and reference frames", () => {
  NodeAssert.throws(() => request({ ...spec, model: "veo-3.1", duration: 5 }, "/"));
  NodeAssert.throws(() => request({ ...spec, end: "frame" }, "/"));
  const key = "a".repeat(36) + ".png";
  const { args, body } = request({ ...spec, start: key, end: key }, "/frames");
  NodeAssert.equal(JSON.parse(body).aspect_ratio, undefined);
  NodeAssert.deepEqual(args.slice(-4), [
    "--image",
    "/frames/" + key,
    "--end-image",
    "/frames/" + key,
  ]);
});
NodeTest.test(
  "One quote authorizes one capped submission. Reopening waits on the same paid job.",
  async (t) => {
    const root = await temp(t);
    let record;
    const stages = [];
    const calls = [];
    const cli = async (args) => {
      calls.push(args);
      if (args.includes("--dry-run")) return '{"estimate":{"usd":0.45}}';
      if (args.includes("--no-wait")) return '{"job_id":"job_abcdefgh-1234"}';
      if (calls.length === 3) throw Error("offline");
      await NodeFSP.writeFile(NodePath.join(args[args.indexOf("-o") + 1], "clip.mp4"), "fixture");
      return "";
    };
    const session = () =>
      generator(
        root,
        () => record,
        (_, r) => {
          record = r;
          stages.push(r.status);
        },
        async (file) => NodeAssert.equal(await NodeFSP.readFile(file, "utf8"), "fixture"),
        cli,
      );
    const gen = session();
    await NodeAssert.rejects(gen.submit("bad"));
    const quote = await gen.quote(spec);
    NodeAssert.equal(calls.length, 1);
    await gen.submit(quote.key);
    NodeAssert.deepEqual(calls[1].slice(-4), ["--max-usd", "0.45", "--idempotency-key", quote.key]);
    await NodeAssert.rejects(gen.submit(quote.key));
    await t.waitFor(() => NodeAssert.equal(record?.status, "interrupted"));
    await session().retry(quote.key);
    await t.waitFor(() => NodeAssert.equal(record?.status, "complete"));
    NodeAssert.equal(calls.filter((a) => a.includes("--no-wait")).length, 1);
    NodeAssert.equal(calls[3][2], "job_abcdefgh-1234");
    NodeAssert.deepEqual(stages, [
      "submitting",
      "waiting",
      "interrupted",
      "waiting",
      "preparing",
      "complete",
    ]);
    NodeAssert.ok(record.finishedAt >= record.startedAt);
    NodeAssert.equal(record.model, "Seedance 2.5");
  },
);
NodeTest.test(
  "Imports, checks external edits and renders mixed audio and silent clips",
  async (t) => {
    const root = await temp(t);
    const connection = NodePath.join(root, "connection.json");
    const server = start(root, connection, undefined, { mcpApproved: true });
    await NodeEvents.once(server, "listening");
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    const { url } = JSON.parse(await NodeFSP.readFile(connection, "utf8"));
    const post = (route, value) =>
      fetch(url + route, {
        method: "POST",
        body: Buffer.isBuffer(value) ? value : JSON.stringify(value),
      });
    const state = async () => await (await fetch(url + "state")).json();
    NodeAssert.equal(
      (await fetch(url + "state", { headers: { Origin: "https://example.org" } })).status,
      403,
    );
    NodeAssert.equal((await fetch(new URL("/state", url))).status, 403);
    const { revision } = await state();
    await NodeFSP.writeFile(NodePath.join(root, "job.json"), "{");
    NodeAssert.equal((await state()).job.key, "invalid");
    NodeAssert.equal((await post("quote", spec)).status, 400);
    await NodeFSP.rm(NodePath.join(root, "job.json"));
    const clips = [];
    for (const sound of [true, false]) {
      const file = NodePath.join(root, sound ? "audio.mp4" : "silent.mp4");
      await run("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=blue:s=320x180:d=1:r=30",
        ...(sound ? ["-f", "lavfi", "-i", "sine=d=1"] : []),
        "-c:v",
        "libx264",
        file,
      ]);
      const a = await (await post("import/test.mp4", await NodeFSP.readFile(file))).json();
      NodeAssert.equal(a.audio, sound);
      const res = await fetch(url + "media/" + a.id + "/preview.mp4", {
        headers: { Range: "bytes=0-9" },
      });
      NodeAssert.equal(res.status, 206);
      NodeAssert.equal((await res.arrayBuffer()).byteLength, 10);
      clips.push({ asset: a.id, start: 0.1, end: 0.7, volume: 0.4 });
    }
    const cut = { ratio: "9:16", clips };
    NodeAssert.equal(
      (await post("save", { revision, cut: { ...cut, clips: [{ ...clips[0], start: -1 }] } }))
        .status,
      400,
    );
    await NodeFSP.writeFile(NodePath.join(root, "timeline.json"), JSON.stringify(cut));
    NodeAssert.equal((await post("save", { revision, cut })).status, 409);
    const edited = await state();
    NodeAssert.deepEqual(edited.cut, cut);
    const view = "01234567-0123-4567-89ab-0123456789ab";
    const share = async (time) =>
      await (await post("share", { view, revision: edited.revision, time })).json();
    const first = await share(0.35);
    const second = await share(0.6);
    NodeAssert.equal(first.shot, 1);
    NodeAssert.equal(second.shot, 2);
    NodeAssert.equal(second.previous.index, 0);
    NodeAssert.equal(Buffer.from(second.image, "base64").subarray(0, 2).toString("hex"), "ffd8");
    const agent = (tool, args = {}) => post("agent", { scene: second.scene, tool, ...args });
    NodeAssert.equal((await agent("studio_scene", { scene: "invalid" })).status, 400);
    NodeAssert.equal((await agent("studio_frame", { seconds: 1.2 })).status, 200);
    NodeAssert.equal((await agent("studio_transport", { action: "seek", seconds: 4 })).status, 400);
    await agent("studio_transport", { action: "seek", seconds: 1 });
    const local = async () => await (await fetch(url + "state/" + view)).json();
    NodeAssert.equal((await state()).transport, undefined);
    await agent("studio_transport", { action: "play" });
    const transport = (await local()).transport;
    NodeAssert.equal(transport.seconds, 1);
    await post("ack", { view, id: transport.id });
    const play = (await local()).transport;
    NodeAssert.equal(play.action, "play");
    await post("ack", { view, id: play.id });
    NodeAssert.equal((await local()).transport, undefined);
    const tiny = await (await agent("studio_export", { from: 0.59, to: 0.69 })).json();
    const exact = await run("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "stream=nb_frames",
      "-select_streams",
      "v:0",
      "-of",
      "csv=p=0",
      tiny.path,
    ]);
    NodeAssert.equal(+exact, 3);
    const batch = (operations) => agent("studio_batch", { operations });
    NodeAssert.equal(
      (await batch([{ action: "duplicate" }, { action: "move", to: 9 }])).status,
      400,
    );
    NodeAssert.deepEqual((await state()).cut, cut);
    NodeAssert.equal(
      (
        await batch([
          { action: "split", at: 0.4 },
          { action: "move", to: 1 },
        ])
      ).status,
      200,
    );
    NodeAssert.equal((await state()).cut.clips[0].start, 0.4);
    NodeAssert.equal((await agent("studio_undo")).status, 200);
    NodeAssert.deepEqual((await state()).cut, cut);
    await NodeFSP.writeFile(NodePath.join(root, "timeline.json"), "{");
    NodeAssert.equal((await post("restore", {})).status, 200);
    NodeAssert.deepEqual((await state()).cut, cut);
    NodeAssert.equal((await post("restore", {})).status, 400);
    await NodeFSP.rm(NodePath.join(root, "timeline.json"));
    NodeAssert.equal((await post("restore", {})).status, 200);
    NodeAssert.deepEqual((await state()).cut, cut);
    NodeAssert.equal((await agent("studio_edit", { volume: 5 })).status, 400);
    NodeAssert.equal((await agent("studio_edit", { volume: 0 })).status, 200);
    NodeAssert.equal((await state()).cut.clips[0].volume, 0.4);
    NodeAssert.equal((await state()).cut.clips[1].volume, 0);
    NodeAssert.equal((await agent("studio_edit", { scene: first.scene, volume: 0 })).status, 400);
    NodeAssert.equal((await agent("studio_scene")).status, 200);
    await post("revoke", { view });
    NodeAssert.equal((await agent("studio_scene")).status, 400);
    await NodeFSP.writeFile(NodePath.join(root, "timeline.json"), JSON.stringify(cut));
    const result = await (await post("export", { revision: edited.revision })).json();
    const probe = JSON.parse(
      await run("ffprobe", [
        "-v",
        "error",
        "-show_entries",
        "stream=width,height,codec_name:format=duration",
        "-of",
        "json",
        result.path,
      ]),
    );
    NodeAssert.equal(probe.streams[0].height, 1920);
    NodeAssert.equal(probe.streams[1].codec_name, "aac");
    NodeAssert.ok(Math.abs(+probe.format.duration - 1.2) < 0.04);
  },
);

NodeTest.test(
  "Unknown submission preserves the price and key across a restart and blocks replacement",
  async (t) => {
    const root = await temp(t);
    let record;
    const keys = [];
    const cli = async (args) => {
      if (args.includes("--dry-run")) return '{"estimate":{"usd":0.17}}';
      if (args[0] === "jobs") throw Error("offline");
      keys.push(args.at(-1));
      if (keys.length === 1) throw Error("network");
      return '{"job_id":"job_1234abcd"}';
    };
    const create = () =>
      generator(
        root,
        () => record,
        (_, data) => {
          record = data;
        },
        async () => {},
        cli,
      );
    const original = create();
    const { key } = await original.quote(spec);
    await NodeAssert.rejects(original.submit(key));
    const restart = create();
    await NodeAssert.rejects(restart.quote(spec));
    await restart.retry(key);
    await t.waitFor(() => NodeAssert.equal(record.status, "interrupted"));
    NodeAssert.deepEqual(keys, [key, key]);
    NodeAssert.equal(record.usd, 0.17);
    await NodeAssert.rejects(restart.quote(spec));
    restart.archive(key);
    NodeAssert.ok((await restart.quote(spec)).key !== key);
  },
);

NodeTest.test(
  "A fractional-rate trim never borrows a frame from the shot after the out point",
  async (t) => {
    const root = await temp(t);
    const source = NodePath.join(root, "cut.mp4");
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=black:size=160x90:r=24000/1001:d=3",
      "-vf",
      "drawbox=color=white:t=fill:enable='between(n,17,38)'",
      "-c:v",
      "libx264",
      source,
    ]);
    const asset = await ingest(root, source, "shot.mp4");
    const start = (17 * 1001) / 24000,
      end = (39 * 1001) / 24000;
    const cut = { ratio: "16:9", clips: [{ asset: asset.id, start, end, volume: 1 }] };
    const movie = await render(root, cut, [asset]);
    const bytes = NodePath.join(root, "gray");
    await run("ffmpeg", [
      "-v",
      "error",
      "-i",
      movie,
      "-vf",
      "scale=1:1,format=gray",
      "-fps_mode",
      "passthrough",
      "-f",
      "rawvideo",
      bytes,
    ]);
    const pixels = await NodeFSP.readFile(bytes);
    NodeAssert.equal(pixels.length, Math.round((end - start) * 30));
    NodeAssert.ok(
      pixels.every((x) => x > 235),
      "Export leaked an adjacent black frame.",
    );
    const parts = Array.from({ length: 10 }, (_, i) => ({
      ...cut.clips[0],
      start: i * 0.25,
      end: (i + 1) * 0.25,
      volume: i % 2,
    }));
    const split = await render(root, { ...cut, clips: parts }, [asset]);
    const info = await run("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=nb_frames,duration",
      "-of",
      "json",
      split,
    ]);
    const [video] = JSON.parse(info).streams;
    NodeAssert.equal(+video.nb_frames, 75);
    NodeAssert.equal(+video.duration, 2.5);
  },
);

NodeTest.test(
  "Queued cancellation requires the current job and cannot turn into an interrupted receipt",
  async (t) => {
    const root = await temp(t);
    let record;
    const cli = async (args, body, signal) => {
      if (args.includes("--dry-run")) return '{"estimate":{"usd":0.2}}';
      if (args.includes("--no-wait")) return '{"job_id":"job_12345678"}';
      if (args[1] === "cancel") return "{}";
      signal.throwIfAborted();
      await NodeEvents.once(signal, "abort");
      throw Error("aborted");
    };
    const gen = generator(
      root,
      () => record,
      (_, r) => {
        record = r;
      },
      async () => NodeAssert.fail(),
      cli,
    );
    const q = await gen.quote(spec);
    await gen.submit(q.key);
    await NodeAssert.rejects(gen.cancel("wrong"));
    await gen.cancel(q.key);
    await t.waitFor(() => NodeAssert.equal(record.status, "cancelled"));
    await t.waitFor(async () => NodeAssert.ok((await gen.quote(spec)).key));
    NodeAssert.equal(record.status, "cancelled");
  },
);
NodeTest.test(
  "A crash during preview preparation recovers the local download without contacting Sume",
  async (t) => {
    const root = await temp(t);
    const key = "a".repeat(36);
    const dir = NodePath.join(root, "media", key);
    await NodeFSP.mkdir(dir, { recursive: true });
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=blue:s=160x90:d=0.3",
      "-c:v",
      "libx264",
      "-f",
      "mp4",
      NodePath.join(dir, "source"),
    ]);
    await NodeFSP.writeFile(
      NodePath.join(root, "job.json"),
      JSON.stringify({ key, id: "job_aabbccdd", name: "fixture.mp4", status: "preparing" }),
    );
    const connection = NodePath.join(root, "test.json");
    const server = start(root, connection, async () => NodeAssert.fail("No remote request needed"));
    await NodeEvents.once(server, "listening");
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    const { url } = JSON.parse(await NodeFSP.readFile(connection, "utf8"));
    await t.waitFor(async () =>
      NodeAssert.equal((await (await fetch(url + "state")).json()).job.status, "complete"),
    );
    const assets = JSON.parse(await NodeFSP.readFile(NodePath.join(root, "assets.json"), "utf8"));
    NodeAssert.deepEqual(
      assets.map((a) => a.id),
      [key],
    );
  },
);

NodeTest.test(
  "Changing volume cannot change decoded video frames on fractional cuts",
  async (t) => {
    const root = await temp(t);
    const path = NodePath.join(root, "source.mp4");
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=192x108:r=24000/1001:d=2",
      "-f",
      "lavfi",
      "-i",
      "sine=d=2",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      path,
    ]);
    const a = await ingest(root, path, "source.mp4");
    const both = async (volume) => {
      const split = (13 * 1001) / 24000;
      const movie = await render(
        root,
        {
          ratio: "16:9",
          clips: [
            { asset: a.id, start: 0.1, end: split, volume },
            { asset: a.id, start: split, end: 1.2, volume: 1 },
          ],
        },
        [a],
      );
      const hash = (stream) =>
        run("ffmpeg", ["-v", "error", "-i", movie, "-map", "0:" + stream, "-f", "hash", "-"]);
      return [await hash("v"), await hash("a")];
    };
    const [v1, a1] = await both(1);
    const [v2, a2] = await both(0.5);
    NodeAssert.equal(v1, v2);
    NodeAssert.notEqual(a1, a2);
  },
);

NodeTest.test("A staged frontend activates once and respects a later custom rebuild", async (t) => {
  const { activatePending, frontendId } = await import("../../../host/frontend.mjs");
  const dir = await temp(t),
    index = NodePath.join(dir, "index.html");
  const pending = NodePath.join(dir, ".studio-next");
  await NodeFSP.mkdir(NodePath.join(pending, "build", "assets"), { recursive: true });
  await NodeFSP.writeFile(index, "base");
  await NodeFSP.writeFile(NodePath.join(pending, "replace.sha256"), frontendId(index));
  await NodeFSP.writeFile(NodePath.join(pending, "build", "index.html"), "reviewed");
  await NodeFSP.writeFile(NodePath.join(pending, "build", "assets", "app.js"), "test");
  await NodeFSP.writeFile(index, "custom");
  activatePending(dir);
  NodeAssert.equal(await NodeFSP.readFile(index, "utf8"), "custom");
  await NodeFSP.writeFile(index, "base");
  activatePending(dir);
  activatePending(dir);
  NodeAssert.equal(await NodeFSP.readFile(index, "utf8"), "reviewed");
  NodeAssert.equal(await NodeFSP.readFile(NodePath.join(dir, "assets", "app.js"), "utf8"), "test");
});

NodeTest.test(
  "Export matches FFmpeg reference frame IDs at integer and fractional rates in two time bases",
  async (t) => {
    const root = await temp(t);
    // Each source frame encodes its index in eight black and white vertical bars.
    for (let n = 0; n < 120; n++) {
      const row = Buffer.from(
        Array.from({ length: 160 }, (_, x) => (n & (1 << Math.floor(x / 20)) ? 255 : 0)),
      );
      const data = Buffer.concat([Buffer.from("P5\n160 90\n255\n"), ...Array(90).fill(row)]);
      await NodeFSP.writeFile(NodePath.join(root, String(n).padStart(3, "0") + ".pgm"), data);
    }
    for (const [numerator, denominator] of [
      [30, 1],
      [60, 1],
      [24000, 1001],
      [30000, 1001],
    ]) {
      const file = NodePath.join(root, "codes.mp4");
      await run("ffmpeg", [
        "-v",
        "error",
        "-framerate",
        numerator + "/" + denominator,
        "-i",
        NodePath.join(root, "%03d.pgm"),
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        file,
      ]);
      const start = numerator === 30 ? 0 : 0.5;
      const seconds = numerator === 30 ? 2 : 1;
      const end = start + seconds;
      const decode = async (source, prefix, label) => {
        const output = NodePath.join(root, label + "-" + numerator);
        await run("ffmpeg", [
          "-v",
          "error",
          "-i",
          source,
          "-vf",
          prefix + "scale=8:1:flags=area,format=gray",
          "-fps_mode",
          "passthrough",
          "-f",
          "rawvideo",
          output,
        ]);
        const raw = await NodeFSP.readFile(output);
        NodeAssert.equal(raw.length, seconds * 30 * 8);
        return Array.from({ length: seconds * 30 }, (_, i) =>
          raw
            .subarray(i * 8, i * 8 + 8)
            .reduce((acc, pixel, bit) => acc + (pixel > 128 ? 1 << bit : 0), 0),
        );
      };
      // Use FFmpeg's default sampling directly on the native source, independent of the export graph.
      const expected = await decode(
        file,
        `trim=start=${start}:end=${end},setpts=PTS-STARTPTS,fps=30,`,
        "reference",
      );
      NodeAssert.equal(expected[0], Math.ceil((start * numerator) / denominator));
      const microseconds = NodePath.join(root, "microseconds.mp4");
      await run("ffmpeg", [
        "-v",
        "error",
        "-i",
        file,
        "-c",
        "copy",
        "-video_track_timescale",
        "1000000",
        microseconds,
      ]);
      for (const input of [file, microseconds]) {
        const a = await ingest(root, input, "codes.mp4");
        const out = await render(
          root,
          { ratio: "16:9", clips: [{ asset: a.id, start, end, volume: 1 }] },
          [a],
        );
        const label = input === file ? "native" : "microseconds";
        NodeAssert.deepEqual(
          await decode(out, "", label),
          expected,
          `Source frame IDs at ${numerator}/${denominator} fps, ${label} time base`,
        );
      }
    }
  },
);

NodeTest.test(
  "Projects isolate assets, timeline saves, agent edits and exports, then reopen after restart",
  async (t) => {
    const root = await temp(t);
    const conn = NodePath.join(root, "connection.json");
    let server;
    async function boot() {
      server = start(root, conn, async () => NodeAssert.fail("No provider needed"), {
        mcpApproved: true,
      });
      await NodeEvents.once(server, "listening");
      return JSON.parse(await NodeFSP.readFile(conn, "utf8")).url;
    }
    async function close() {
      const closed = NodeEvents.once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
    let base = await boot();
    t.after(close);
    const get = async (path) => (await fetch(base + path)).json();
    const post = async (path, value) =>
      fetch(base + path, {
        method: "POST",
        body: Buffer.isBuffer(value) ? value : JSON.stringify(value),
      });
    const main = await get("state");
    NodeAssert.equal((await post("projects", { name: "../bad" })).status, 400);
    const item = await (await post("projects", { name: "Launch" })).json();
    NodeAssert.equal((await post("projects", { name: "launch" })).status, 400);
    const prefix = "project/" + item.id + "/";
    const initial = await get(prefix + "state");
    NodeAssert.equal(initial.cut.clips.length, 0);
    NodeAssert.equal(initial.assets.length, 0);
    NodeAssert.notEqual(initial.path, main.path);
    const still = NodePath.join(root, "still.png"),
      tone = NodePath.join(root, "tone.wav");
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=navy:s=320x180",
      "-frames:v",
      "1",
      still,
    ]);
    await run("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=650:d=2", tone]);
    const image = await (
      await post(prefix + "import/still.png", await NodeFSP.readFile(still))
    ).json();
    const sound = await (
      await post(prefix + "import/tone.wav", await NodeFSP.readFile(tone))
    ).json();
    NodeAssert.equal(image.kind, "image");
    NodeAssert.equal(sound.kind, "audio");
    const cut = {
      ratio: "16:9",
      clips: [{ asset: image.id, start: 0, end: 2, volume: 1 }],
      soundtracks: [{ id: "mix", asset: sound.id, offset: 0.5, start: 0.2, end: 1.2, volume: 0.5 }],
    };
    NodeAssert.equal((await post("save", { cut, revision: main.revision })).status, 400);
    const edited = await (await post(prefix + "save", { cut, revision: initial.revision })).json();
    NodeAssert.deepEqual(edited.cut, cut);
    const shared = await (
      await post(prefix + "share", { revision: edited.revision, view: "a".repeat(36), time: 0.6 })
    ).json();
    NodeAssert.equal(shared.shot, 1);
    const tool = await (
      await post("agent", { tool: "studio_edit", scene: shared.scene, volume: 0.7 })
    ).json();
    NodeAssert.equal(tool.clip.volume, 0.7);
    NodeAssert.deepEqual((await get("state")).cut, main.cut);
    const path = (
      await (
        await post("agent", { tool: "studio_export", scene: shared.scene, from: 0.25, to: 1.75 })
      ).json()
    ).path;
    NodeAssert.ok(path.startsWith(item.path + "/exports/"));
    const pcm = NodePath.join(root, "pcm");
    await run("ffmpeg", [
      "-v",
      "error",
      "-i",
      path,
      "-vn",
      "-ac",
      "1",
      "-ar",
      "8000",
      "-f",
      "s16le",
      pcm,
    ]);
    const samples = await NodeFSP.readFile(pcm);
    const peak = (second) => {
      let max = 0;
      for (let i = second * 8000; i < second * 8000 + 400; i++)
        max = Math.max(max, Math.abs(samples.readInt16LE(2 * i)));
      return max;
    };
    NodeAssert.ok(
      peak(0.1) < 10 && peak(0.5) > 500 && peak(1.4) < 10,
      "Music must be audible only inside the selected range.",
    );
    const next = await get(prefix + "state");
    const response = await post(prefix + "export-start", {
      revision: next.revision,
      settings: { size: 720, fps: "25", name: "Review", quality: "small", sound: false },
    });
    NodeAssert.equal(response.status, 200);
    await t.waitFor(
      async () => NodeAssert.equal((await get(prefix + "state")).output?.stage, "complete"),
      { timeout: 12000 },
    );
    const file = (await get(prefix + "state")).output.path;
    NodeAssert.equal(NodePath.basename(file).startsWith("Review-"), true);
    const info = JSON.parse(
      await run("ffprobe", [
        "-v",
        "error",
        "-show_entries",
        "stream=width,height,nb_frames",
        "-of",
        "json",
        file,
      ]),
    );
    NodeAssert.deepEqual(info.streams, [{ width: 1280, height: 720, nb_frames: "50" }]);
    await close();
    base = await boot();
    NodeAssert.equal((await get("projects")).projects.length, 2);
    NodeAssert.deepEqual((await get(prefix + "state")).cut, next.cut);
    NodeAssert.equal((await get("state")).assets.length, 0);
  },
);

NodeTest.test("Studio v2 manifest and extracted MCP tools.json match contract", () => {
  const dir = fileURLToPath(new URL("../", import.meta.url));
  const manifest = readManifest(dir);
  NodeAssert.equal(manifest.api, 2);
  NodeAssert.equal(manifest.id, "studio");
  NodeAssert.deepEqual(manifest.aliases, ["decocereus.studio"]);
  NodeAssert.equal(manifest.version, "1.1.0");
  NodeAssert.equal(manifest.trust, "native");
  NodeAssert.equal(manifest.web.entry, "web/dist/index.html");
  NodeAssert.equal(manifest.main, "server/index.mjs");
  NodeAssert.ok(manifest.activationEvents.includes("onStartupFinished"));
  NodeAssert.ok(manifest.activationEvents.includes("onHandoff"));
  NodeAssert.ok(manifest.activationEvents.includes("onMcp"));
  NodeAssert.ok(manifest.permissions.includes("handoff.receive"));
  NodeAssert.ok(!manifest.permissions.includes("handoff.send:studio"));
  NodeAssert.ok(manifest.permissions.includes("composer.brief"));
  NodeAssert.ok(manifest.permissions.includes("storage"));
  NodeAssert.ok(manifest.permissions.includes("clipboard.write"));
  NodeAssert.ok(manifest.permissions.includes("mcp"));
  NodeAssert.deepEqual(manifest.contributes.mcp, {
    id: "studio",
    title: "Studio",
    tools: "server/tools.json",
  });
  const tools = readTools(dir, manifest);
  NodeAssert.deepEqual(
    tools.map((t) => t.name),
    [
      "studio_timeline",
      "studio_batch",
      "studio_undo",
      "studio_scene",
      "studio_frame",
      "studio_edit",
      "studio_transport",
      "studio_export",
    ],
  );
});

NodeTest.test(
  "Resumable, submitting, interrupted and corrupt jobs enforce lifecycle safety and drain",
  async (t) => {
    const root = await temp(t);
    const key = "11111111-1111-4111-8111-111111111111";
    const project = { id: "p-jobs", name: "Jobs", path: root };

    // No job.json
    NodeAssert.equal(shouldResume(project), false);
    NodeAssert.deepEqual(pendingJobs(project), []);

    // Terminal job statuses are not resumable and do not block lifecycle
    for (const status of ["complete", "cancelled", "archived"]) {
      await NodeFSP.writeFile(
        NodePath.join(root, "job.json"),
        JSON.stringify({ key, id: "job_12345678", name: "clip.mp4", status }),
      );
      NodeAssert.equal(shouldResume(project), false);
      NodeAssert.deepEqual(pendingJobs(project), []);
    }

    // Corrupt job blocks lifecycle without resuming
    await NodeFSP.writeFile(NodePath.join(root, "job.json"), "{broken");
    NodeAssert.equal(shouldResume(project), false);
    const corrupt = pendingJobs(project);
    NodeAssert.equal(corrupt.length, 1);
    NodeAssert.equal(corrupt[0].blocksLifecycle, true);
    NodeAssert.equal(corrupt[0].resumable, false);
    NodeAssert.equal(corrupt[0].key, "invalid");

    // Submitting without receipt transitions to interrupted on open without resubmitting
    await NodeFSP.writeFile(
      NodePath.join(root, "job.json"),
      JSON.stringify({ key, name: "clip.mp4", status: "submitting" }),
    );
    NodeAssert.equal(shouldResume(project), true);
    const submittingJobs = pendingJobs(project);
    NodeAssert.equal(submittingJobs.length, 1);
    NodeAssert.equal(submittingJobs[0].status, "submitting");
    NodeAssert.equal(submittingJobs[0].resumable, false);
    NodeAssert.equal(submittingJobs[0].blocksLifecycle, true);

    let cliCalls = 0;
    const appSubmitting = openStudio({
      project,
      generationCli: async () => {
        cliCalls++;
        NodeAssert.fail("Must never resubmit an ambiguous submitting job");
      },
    });
    t.after(() => appSubmitting.stop());
    NodeAssert.equal(cliCalls, 0);
    const afterOpen = JSON.parse(await NodeFSP.readFile(NodePath.join(root, "job.json"), "utf8"));
    NodeAssert.equal(afterOpen.status, "interrupted");
    NodeAssert.equal(shouldResume(project), false);
    const interruptedJobs = appSubmitting.pendingJobs();
    NodeAssert.equal(interruptedJobs.length, 1);
    NodeAssert.equal(interruptedJobs[0].status, "interrupted");
    NodeAssert.equal(interruptedJobs[0].blocksLifecycle, true);

    // Draining with an interrupted job returns immediately without bricking archive
    const drainedInterrupted = await appSubmitting.drain({ deadlineMs: 500 });
    NodeAssert.equal(drainedInterrupted.busy, false);
    NodeAssert.equal(drainedInterrupted.jobs.length, 1);
    await appSubmitting.handleRpc({ method: "POST", route: "archive", data: { key } });
    NodeAssert.deepEqual(appSubmitting.pendingJobs(), []);

    // Waiting job resumes once, blocks drain without being cancelled, and rejects new work while draining
    const gate = Promise.withResolvers();
    const waitStarted = Promise.withResolvers();
    const waitCalls = [];
    await NodeFSP.writeFile(
      NodePath.join(root, "job.json"),
      JSON.stringify({ key, id: "job_resume001", name: "resumed.mp4", status: "waiting" }),
    );
    NodeAssert.equal(shouldResume(project), true);
    const waitingJobs = pendingJobs(project);
    NodeAssert.equal(waitingJobs.length, 1);
    NodeAssert.equal(waitingJobs[0].resumable, true);
    NodeAssert.equal(waitingJobs[0].blocksLifecycle, true);

    const appWaiting = openStudio({
      project,
      generationCli: async (args, _input, signal) => {
        waitCalls.push(args);
        if (args[1] === "wait") {
          waitStarted.resolve();
          await Promise.race([
            gate.promise,
            new Promise((_, reject) =>
              signal?.addEventListener("abort", () => reject(Error("aborted")), { once: true }),
            ),
          ]);
          const outDir = args[args.indexOf("-o") + 1];
          await run("ffmpeg", [
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=blue:s=160x90:d=0.3",
            "-c:v",
            "libx264",
            NodePath.join(outDir, "clip.mp4"),
          ]);
          return "";
        }
        throw Error("Unexpected CLI call: " + args.join(" "));
      },
    });
    t.after(() => appWaiting.stop());
    await waitStarted.promise;
    NodeAssert.equal(appWaiting.busy(), true);

    const drainPromise = appWaiting.drain({ deadlineMs: 80 });
    await NodeAssert.rejects(
      () => appWaiting.handleRpc({ method: "POST", route: "quote", data: spec }),
      { status: 409, code: "EXTENSION_BUSY" },
    );
    const drainedBusy = await drainPromise;
    NodeAssert.equal(drainedBusy.busy, true);
    NodeAssert.equal(drainedBusy.jobs.length, 1);
    // Paid job must NOT have been cancelled by drain
    const stillWaiting = JSON.parse(
      await NodeFSP.readFile(NodePath.join(root, "job.json"), "utf8"),
    );
    NodeAssert.equal(stillWaiting.status, "waiting");

    gate.resolve();
    await t.waitFor(() => NodeAssert.deepEqual(appWaiting.pendingJobs(), []), { timeout: 10000 });
    NodeAssert.equal(waitCalls.filter((a) => a.includes("--no-wait")).length, 0);
    NodeAssert.equal(waitCalls.filter((a) => a[1] === "wait").length, 1);
  },
);

NodeTest.test(
  "Runtime viewInstanceId binding, cross-project agent invoke, cross-project disposeView and RPC agent block",
  async (t) => {
    const dir = await temp(t);
    const pathA = NodePath.join(dir, "projA");
    const pathB = NodePath.join(dir, "projB");
    await NodeFSP.mkdir(pathA);
    await NodeFSP.mkdir(pathB);

    const sample = NodePath.join(dir, "sample.mp4");
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=green:s=320x180:d=1:r=30",
      "-f",
      "lavfi",
      "-i",
      "sine=d=1",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      sample,
    ]);

    const peerList = [];
    const appA = openStudio({
      project: { id: "proj-a", name: "A", path: pathA },
      peers: () => peerList,
    });
    const appB = openStudio({
      project: { id: "proj-b", name: "B", path: pathB },
      peers: () => peerList,
    });
    peerList.push(appA, appB);
    t.after(() => {
      appA.stop();
      appB.stop();
    });

    NodeAssert.deepEqual(appA.executeCommand({ command: "studio.open" }), { view: "studio.main" });
    NodeAssert.throws(() => appA.executeCommand({ command: "studio.bad" }), {
      status: 404,
    });

    const assetA = await appA.receive({ type: "video/mp4", path: sample, name: "a.mp4" });
    const assetB = await appB.receive({ type: "video/mp4", path: sample, name: "b.mp4" });

    const sidA = "11111111-1111-4111-8111-111111111111";
    const sidB = "22222222-2222-4222-8222-222222222222";

    const stA0 = await appA.handleRpc({ method: "GET", route: "state", viewInstanceId: sidA });
    const stA1 = await appA.handleRpc({
      method: "POST",
      route: "save",
      viewInstanceId: sidA,
      data: {
        revision: stA0.revision,
        cut: { ratio: "16:9", clips: [{ asset: assetA.id, start: 0, end: 0.8, volume: 1 }] },
      },
    });
    const stB0 = await appB.handleRpc({ method: "GET", route: "state", viewInstanceId: sidB });
    const stB1 = await appB.handleRpc({
      method: "POST",
      route: "save",
      viewInstanceId: sidB,
      data: {
        revision: stB0.revision,
        cut: { ratio: "16:9", clips: [{ asset: assetB.id, start: 0, end: 0.8, volume: 1 }] },
      },
    });

    // Spoofed view in body must be overridden by host-supplied viewInstanceId (sidA)
    const shareA = await appA.handleRpc({
      method: "POST",
      route: "share",
      viewInstanceId: sidA,
      data: { view: sidB, time: 0.2, revision: stA1.revision },
    });
    const shareB = await appB.handleRpc({
      method: "POST",
      route: "share",
      viewInstanceId: sidB,
      data: { view: sidB, time: 0.2, revision: stB1.revision },
    });

    // Normal webview RPC must NEVER allow agent route
    await NodeAssert.rejects(
      () =>
        appA.handleRpc({
          method: "POST",
          route: "agent",
          viewInstanceId: sidA,
          data: { tool: "studio_scene", scene: shareA.scene },
        }),
      { status: 403 },
    );

    // Undeclared MCP tool must fail
    await NodeAssert.rejects(
      () => appA.agent({ name: "studio_unknown", arguments: { scene: shareA.scene } }),
      { status: 400 },
    );

    // Cross-project agent invocation finds shareA via peers() and queues transport for sidA (not sidB!)
    const edited = await appB.agent({
      name: "studio_edit",
      arguments: { scene: shareA.scene, volume: 0.5 },
    });
    NodeAssert.equal(edited.clip.volume, 0.5);
    const stateForA = await appA.handleRpc({
      method: "GET",
      route: "state/" + sidB,
      viewInstanceId: sidA,
    });
    NodeAssert.equal(stateForA.transport?.action, "seek");
    // Without viewInstanceId, sidB must NOT have received sidA's seek command
    const stateForBSpoof = await appA.handleRpc({ method: "GET", route: "state/" + sidB });
    NodeAssert.equal(stateForBSpoof.transport, undefined);

    // Cross-project view disposal: disposing sidA through appB revokes shareA in appA without touching shareB in appB
    appB.disposeView(sidA);
    await NodeAssert.rejects(
      () => appA.agent({ name: "studio_scene", arguments: { scene: shareA.scene } }),
      /share this scene again/,
    );
    const stillValidB = await appA.agent({
      name: "studio_scene",
      arguments: { scene: shareB.scene },
    });
    NodeAssert.equal(stillValidB.asset.id, assetB.id);
  },
);

NodeTest.test(
  "Studio media and timeline-image support closed, open, suffix ranges, HEAD, and reject malformed ranges and oversized frames",
  async (t) => {
    const root = await temp(t);
    const connection = NodePath.join(root, "connection.json");
    const server = start(root, connection);
    await NodeEvents.once(server, "listening");
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    const { url } = JSON.parse(await NodeFSP.readFile(connection, "utf8"));
    const sample = NodePath.join(root, "av.mp4");
    await run("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=red:s=320x180:d=1:r=30",
      "-f",
      "lavfi",
      "-i",
      "sine=d=1",
      "-c:v",
      "libx264",
      "-c:a",
      "aac",
      sample,
    ]);
    const asset = await (
      await fetch(url + "import/av.mp4", { method: "POST", body: await NodeFSP.readFile(sample) })
    ).json();
    const previewFile = NodePath.join(root, "media", asset.id, "preview.mp4");
    const bytes = await NodeFSP.readFile(previewFile);
    const mediaUrl = url + "media/" + asset.id + "/preview.mp4";

    const head = await fetch(mediaUrl, { method: "HEAD" });
    NodeAssert.equal(head.status, 200);
    NodeAssert.equal(head.headers.get("content-length"), String(bytes.length));
    NodeAssert.equal(head.headers.get("accept-ranges"), "bytes");
    NodeAssert.equal((await head.arrayBuffer()).byteLength, 0);

    const headSuffix = await fetch(mediaUrl, { method: "HEAD", headers: { Range: "bytes=-24" } });
    NodeAssert.equal(headSuffix.status, 206);
    NodeAssert.equal(
      headSuffix.headers.get("content-range"),
      `bytes ${bytes.length - 24}-${bytes.length - 1}/${bytes.length}`,
    );
    NodeAssert.equal(headSuffix.headers.get("content-length"), "24");
    NodeAssert.equal((await headSuffix.arrayBuffer()).byteLength, 0);

    for (const [range, from, to] of [
      ["bytes=0-15", 0, 15],
      ["bytes=50-", 50, bytes.length - 1],
      ["bytes=-40", bytes.length - 40, bytes.length - 1],
      [`bytes=-${bytes.length + 100}`, 0, bytes.length - 1],
    ]) {
      const res = await fetch(mediaUrl, { headers: { Range: range } });
      NodeAssert.equal(res.status, 206, range);
      NodeAssert.equal(res.headers.get("content-range"), `bytes ${from}-${to}/${bytes.length}`);
      NodeAssert.equal(res.headers.get("content-length"), String(to - from + 1));
      NodeAssert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes.subarray(from, to + 1));
    }

    for (const badRange of [
      `bytes=${bytes.length}-`,
      "bytes=40-20",
      "bytes=-0",
      "bytes=-",
      "bytes=0-5, 10-15",
      "items=0-5",
    ]) {
      const res = await fetch(mediaUrl, { headers: { Range: badRange } });
      NodeAssert.equal(res.status, 416, badRange);
      NodeAssert.equal(res.headers.get("content-range"), `bytes */${bytes.length}`);
      await res.arrayBuffer();
    }

    // timeline-image GET and HEAD
    const waveUrl = url + "timeline-image/" + asset.id + "/wave";
    const waveGet = await fetch(waveUrl);
    NodeAssert.equal(waveGet.status, 200);
    const waveBytes = Buffer.from(await waveGet.arrayBuffer());
    NodeAssert.ok(waveBytes.length > 0);
    const waveHead = await fetch(waveUrl, { method: "HEAD" });
    NodeAssert.equal(waveHead.status, 200);
    NodeAssert.equal(waveHead.headers.get("content-type"), "image/png");
    NodeAssert.equal(waveHead.headers.get("content-length"), String(waveBytes.length));
    NodeAssert.equal((await waveHead.arrayBuffer()).byteLength, 0);

    // Missing media file returns 404
    const missing = await fetch(url + "media/00000000-0000-4000-8000-000000000000/preview.mp4");
    NodeAssert.equal(missing.status, 404);

    // Unapproved MCP agent access returns 403
    const denied = await fetch(url + "agent", {
      method: "POST",
      body: JSON.stringify({ tool: "studio_scene", scene: "invalid" }),
    });
    NodeAssert.equal(denied.status, 403);

    // Oversized frame upload is rejected with 413
    const oversized = await fetch(url + "frame", {
      method: "POST",
      headers: { "Content-Type": "image/jpeg" },
      body: Buffer.alloc(20000001),
    });
    NodeAssert.equal(oversized.status, 413);
  },
);

NodeTest.test("Studio compatibility mcp.mjs launcher delegates to host/mcp.mjs", async (t) => {
  const { spawn } = await import("node:child_process");
  const { createInterface } = await import("node:readline");
  const dir = await temp(t);
  const launcher = fileURLToPath(new URL("./mcp.mjs", import.meta.url));
  const child = spawn(
    process.execPath,
    [launcher, "--connection", NodePath.join(dir, "missing-connect.json")],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const exited = new Promise((resolve) => {
    child.once("error", (error) => resolve({ error }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  const within = (promise, ms, what) => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Timed out after ${ms}ms waiting for ${what}. stderr: ${stderr}`)),
        ms,
      );
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  };
  const lines = createInterface({ input: child.stdout });
  const reader = lines[Symbol.asyncIterator]();
  t.after(async () => {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await within(exited, 2000, "SIGTERM exit").catch(() => {
        child.kill("SIGKILL");
        return within(exited, 2000, "SIGKILL exit").catch(() => {});
      });
    }
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  });
  const nextLine = async (what) => {
    const ended = exited.then(async (result) => {
      // Let output written just before exit reach the reader first.
      await within(closed, 1000, "stdout to close").catch(() => {});
      throw new Error(
        `Launcher ended before ${what}: ${JSON.stringify(result)}. stderr: ${stderr}`,
      );
    });
    ended.catch(() => {});
    const { value, done } = await within(Promise.race([reader.next(), ended]), 5000, what);
    if (done) {
      const result = await within(exited, 1000, "launcher exit").catch(() => "still running");
      throw new Error(
        `Launcher closed stdout before ${what}: ${JSON.stringify(result)}. stderr: ${stderr}`,
      );
    }
    return JSON.parse(value);
  };
  child.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    }) + "\n",
  );
  const init = await nextLine("the initialize reply");
  NodeAssert.equal(init.id, 1);
  NodeAssert.equal(init.result.protocolVersion, "2025-11-25");
  NodeAssert.equal(init.result.serverInfo.name, "studio");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) + "\n");
  const ping = await nextLine("the ping reply");
  NodeAssert.deepEqual(ping.result, {});
  child.stdin.end();
  NodeAssert.deepEqual(await within(exited, 5000, "launcher exit"), { code: 0, signal: null });
});
