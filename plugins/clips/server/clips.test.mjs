import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { resolveMedia, copyVideo, download } from "./download.mjs";
import { open, settings } from "./index.mjs";
import { loadPlugins } from "../../../host/registry.mjs";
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
