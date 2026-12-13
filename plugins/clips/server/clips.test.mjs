import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { resolveMedia, copyVideo, download } from "./download.mjs";
import { open, settings, shouldResume, pendingJobs } from "./index.mjs";
import { loadPlugins, readManifest } from "../../../host/registry.mjs";
import { start } from "../../../host/server.mjs";

async function temp(t) {
  const root = await mkdtemp(join(tmpdir(), "clips-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
test("Download bounds, redirect revalidation and input limits", async (t) => {
  const root = await temp(t);
  const resolve = async (host) => ({
    address: host === "public.example" ? "93.184.216.34" : "127.0.0.1",
  });
  for (const url of [
    "https://localhost/x",
    "file:///example",
    "https://user:pw@public.example/",
    "https://public.example:444/x",
    "https://[::1]/",
    "http://public.example/",
  ])
    await assert.rejects(resolveMedia(url, resolve));
  for (const address of [
    "10.0.1.2",
    "169.254.169.254",
    "192.168.1.1",
    "0.0.0.0",
    "100.64.0.2",
    "172.16.0.2",
    "224.1.2.3",
  ])
    await assert.rejects(resolveMedia("https://example.org", async () => ({ address })));
  let requests = 0;
  const open = async (endpoint) => {
    requests++;
    assert.equal(endpoint.address, "93.184.216.34");
    return { statusCode: 302, headers: { location: "https://private.example/file" }, destroy() {} };
  };
  await assert.rejects(
    download(
      "https://public.example/",
      join(root, "never"),
      AbortSignal.timeout(5000),
      open,
      resolve,
    ),
    /private/,
  );
  assert.equal(requests, 1);
  await assert.rejects(
    copyVideo(Readable.from([Buffer.alloc(3)]), join(root, "limit"), AbortSignal.timeout(5000), 2),
    /512/,
  );
  for (const bad of [{ count: 9 }, { length: 0 }, { start: -3 }, { count: 1.5 }])
    assert.throws(() => settings(bad));
});
test("URL to clips to Studio media, no edits to the timeline, persisted per folder", async (t) => {
  const dir = await temp(t);
  const video = join(dir, "input.mp4");
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x180:d=2.5:r=30",
    "-f",
    "lavfi",
    "-i",
    "sine=d=2.5",
    "-c:v",
    "libx264",
    "-c:a",
    "aac",
    video,
  ]);
  const plugins = await loadPlugins(["studio", "clips"]);
  const bytes = await readFile(video);
  const fake = async (value, dest, signal) =>
    download(
      value,
      dest,
      signal,
      async () =>
        Object.assign(Readable.from([bytes]), {
          statusCode: 200,
          headers: { "content-type": "video/mp4" },
        }),
      async () => ({ address: "93.184.216.34" }),
    );
  plugins.set("clips", { open: (context) => open({ ...context, fetchVideo: fake }) });
  const library = join(dir, "library");
  const conn = join(dir, "connection.json");
  const server = start(library, conn, undefined, plugins);
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const { url } = JSON.parse(await readFile(conn, "utf8"));
  const post = (route, value) =>
    fetch(url + route, {
      method: "POST",
      body: Buffer.isBuffer(value) ? value : JSON.stringify(value),
    });
  const get = async (route) => (await fetch(url + route)).json();
  const next = await (await post("projects", { name: "Second" })).json();
  const clips = "project/" + next.id + "/plugins/clips/";
  const studio = "project/" + next.id + "/plugins/studio/";
  const result = await (
    await post(clips + "url", {
      url: "https://public.example/movie.mp4?token=no-persistence",
      start: 0,
      length: 1,
      count: 3,
    })
  ).json();
  assert.equal(result.clips?.length, 3, result.error);
  assert.deepEqual(
    result.clips.map((c) => c.duration),
    [1, 1, 0.5],
  );
  assert.equal((await get("plugins/clips/state")).batches.length, 0);
  const after = await get(clips + "state");
  assert(!JSON.stringify(after).includes("no-persistence"));
  assert.equal(after.batches.length, 1);
  assert.deepEqual((await readdir(next.path)).sort(), ["Clips", "project.json"]);
  const path = join(next.path, "Clips", result.id, "clip-1.mp4");
  const meta = JSON.parse(
    execFileSync("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_name,duration",
      "-of",
      "json",
      path,
    ]),
  );
  assert.deepEqual(
    meta.streams.map((s) => s.codec_name),
    ["h264", "aac"],
  );
  assert.equal(+meta.streams[0].duration, 1);
  const response = await fetch(url + clips + "video/" + result.id + "/clip-1.mp4", {
    headers: { Range: "bytes=0-15" },
  });
  assert.equal(response.status, 206);
  assert.equal((await response.arrayBuffer()).byteLength, 16);
  const before = await get(studio + "state");
  assert.equal((await post(clips + "to-studio/" + result.id + "/clip-1.mp4", {})).status, 200);
  assert.ok((await readFile(path)).length > 0);
  assert.equal((await post(clips + "to-studio/" + result.id + "/clips.json", {})).status, 404);
  const updated = await get(studio + "state");
  assert.equal(updated.assets.length, 1);
  assert.deepEqual(before.cut, updated.cut);
  assert.equal((await get("state")).assets.length, 0);
  const bad = await post(
    clips + "upload/" + encodeURIComponent(JSON.stringify({ start: 20, length: 1, count: 1 })),
    bytes,
  );
  assert.equal(bad.status, 400);
  assert.deepEqual(await readdir(join(next.path, "Clips")), [result.id]);
});

test("Clips v2 manifest, range streaming/HEAD, RPC, pendingJobs and drain", async (t) => {
  const manifest = readManifest(fileURLToPath(new URL("../", import.meta.url)));
  assert.equal(manifest.api, 2);
  assert.equal(manifest.id, "clips");
  assert.deepEqual(manifest.aliases, ["decocereus.clips"]);
  assert.equal(manifest.version, "1.1.0");
  assert.equal(manifest.trust, "native");
  assert.ok(manifest.permissions.includes("handoff.send:studio"));
  assert.equal(shouldResume({ id: "p1", path: "/nonexistent" }), false);
  assert.deepEqual(pendingJobs({ id: "p1", path: "/nonexistent" }), []);

  const dir = await temp(t);
  const video = join(dir, "input.mp4");
  execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x180:d=1.5:r=30",
    "-f",
    "lavfi",
    "-i",
    "sine=d=1.5",
    "-c:v",
    "libx264",
    "-c:a",
    "aac",
    video,
  ]);
  const bytes = await readFile(video);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  let delivered = null;
  const project = { id: "proj-1", name: "Proj", path: join(dir, "proj") };
  const app = open({
    project,
    deliver: async (to, resource) => {
      delivered = { to, resource };
      return { id: "asset-1", name: resource.name };
    },
    fetchVideo: async (_url, dest, signal) => {
      started.resolve();
      await gate.promise;
      await copyVideo(Readable.from([bytes]), dest, signal);
    },
  });

  assert.deepEqual(app.executeCommand({ command: "clips.open" }), { view: "clips.main" });
  assert.throws(() => app.executeCommand({ command: "clips.nope" }), {
    status: 404,
  });

  const running = app.handleRpc({
    method: "POST",
    route: "url",
    data: { url: "https://public.example/v.mp4", start: 0, length: 1, count: 1 },
  });
  await started.promise;
  assert.equal(app.busy(), true);
  const jobs = app.pendingJobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].kind, "clip");
  assert.equal(jobs[0].blocksLifecycle, true);
  assert.equal(jobs[0].resumable, false);

  const draining = app.drain({ deadlineMs: 80 });
  await assert.rejects(
    () =>
      app.handleRpc({
        method: "POST",
        route: "url",
        data: { url: "https://public.example/v2.mp4", start: 0, length: 1, count: 1 },
      }),
    { status: 409, code: "EXTENSION_BUSY" },
  );
  const drained = await draining;
  assert.equal(drained.busy, true);
  assert.equal(drained.jobs.length, 1);

  gate.resolve();
  const batch = await running;
  assert.equal(app.busy(), false);
  assert.deepEqual(app.pendingJobs(), []);
  assert.equal(batch.clips.length, 1);

  const handoff = await app.handleRpc({
    method: "POST",
    route: `to-studio/${batch.id}/clip-1.mp4`,
  });
  assert.equal(handoff.id, "asset-1");
  assert.equal(delivered.to, "studio");
  assert.equal(delivered.resource.type, "video/mp4");

  await assert.rejects(
    () => app.handleRpc({ method: "GET", route: `video/${batch.id}/clip-1.mp4` }),
    { status: 404 },
  );

  // Test full range + suffix + open-ended + HEAD + malformed/multipart rejection via HTTP server
  const plugins = new Map([["clips", { open: () => app }]]);
  const library = join(dir, "lib");
  const conn = join(dir, "conn.json");
  const server = start(library, conn, undefined, plugins);
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const { url } = JSON.parse(await readFile(conn, "utf8"));
  const clipBytes = await readFile(join(project.path, "Clips", batch.id, "clip-1.mp4"));
  const videoUrl = `${url}plugins/clips/video/${batch.id}/clip-1.mp4`;

  const head = await fetch(videoUrl, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(clipBytes.length));
  assert.equal(head.headers.get("accept-ranges"), "bytes");
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  const headRange = await fetch(videoUrl, { method: "HEAD", headers: { Range: "bytes=-32" } });
  assert.equal(headRange.status, 206);
  assert.equal(
    headRange.headers.get("content-range"),
    `bytes ${clipBytes.length - 32}-${clipBytes.length - 1}/${clipBytes.length}`,
  );
  assert.equal(headRange.headers.get("content-length"), "32");
  assert.equal((await headRange.arrayBuffer()).byteLength, 0);

  for (const [range, from, to] of [
    ["bytes=0-15", 0, 15],
    ["bytes=100-", 100, clipBytes.length - 1],
    ["bytes=-64", clipBytes.length - 64, clipBytes.length - 1],
    [`bytes=-${clipBytes.length + 500}`, 0, clipBytes.length - 1],
  ]) {
    const res = await fetch(videoUrl, { headers: { Range: range } });
    assert.equal(res.status, 206, range);
    assert.equal(res.headers.get("content-range"), `bytes ${from}-${to}/${clipBytes.length}`);
    assert.equal(res.headers.get("content-length"), String(to - from + 1));
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), clipBytes.subarray(from, to + 1));
  }

  for (const badRange of [
    `bytes=${clipBytes.length}-`,
    "bytes=50-10",
    "bytes=-0",
    "bytes=-",
    "bytes=0-5, 10-15",
    "items=0-5",
  ]) {
    const res = await fetch(videoUrl, { headers: { Range: badRange } });
    assert.equal(res.status, 416, badRange);
    assert.equal(res.headers.get("content-range"), `bytes */${clipBytes.length}`);
    await res.arrayBuffer();
  }

  const missing = await fetch(`${url}plugins/clips/video/${batch.id}/clip-6.mp4`);
  assert.equal(missing.status, 404);
});
