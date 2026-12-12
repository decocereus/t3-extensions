import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeEvents from "node:events";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeFSP from "node:fs/promises";
import { generator, request } from "./generate.mjs";
import { start as startHost } from "../../../host/server.mjs";
import { loadPlugins } from "../../../host/registry.mjs";
const studio = await loadPlugins(["studio"]);
const start = (root, connection, provider) => startHost(root, connection, provider, studio);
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
    const server = start(root, connection);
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
      server = start(root, conn, async () => NodeAssert.fail("No provider needed"));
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
