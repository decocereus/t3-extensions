// End-to-end acceptance for the v2 runtime: the production server with real forked
// workers, the real CLI, real packages and real FFmpeg. Offline. Every path, including the
// repo the CLI and store see, is a temporary copy, so no user library or plugin is touched.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { inventory } from "../scripts/upstream-lib.mjs";
import { start } from "./server.mjs";

const source = fileURLToPath(new URL("../", import.meta.url));
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha256 = /^[0-9a-f]{64}$/;
const run = promisify(execFile);

async function fixture(t) {
  const previous = process.env.TMPDIR;
  // Short names: the worker's Unix socket path has a 104-byte limit on macOS.
  const dir = await realpath(await mkdtemp(join(tmpdir(), "t3x-")));
  const scratch = join(dir, "t");
  const repo = join(dir, "repo");
  const connection = join(repo, "Frontend", "studio-connect.json");
  const storeDir = join(dir, "store");
  const library = join(dir, "library");
  await mkdir(scratch);
  process.env.TMPDIR = scratch;
  let server;
  t.after(async () => {
    try {
      if (server?.listening) await close();
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
      await rm(dir, { recursive: true, force: true });
    }
  });

  const ships = (path) => !/(?:\.test\.mjs|\/node_modules|\/\.DS_Store)$/.test(path);
  for (const name of ["host", "scripts", "integration", "packages/sdk", "package.json"])
    if (existsSync(join(source, name)))
      await cp(join(source, name), join(repo, name), { recursive: true, filter: ships });
  await mkdir(join(repo, "plugins"));
  await writeFile(join(repo, "plugins.json"), "[]\n");
  await mkdir(join(repo, "Frontend"));
  await writeFile(join(repo, "Frontend", "index.html"), "<!doctype html><title>Host</title>");

  // The real manifest and server. The web bundle is a fixture until extensions:build has run.
  async function staged(id) {
    const from = join(source, "plugins", id);
    const to = join(dir, "staged", id);
    for (const name of ["plugin.json", "server", "shared", "web/dist"])
      if (existsSync(join(from, name)))
        await cp(join(from, name), join(to, name), { recursive: true, filter: ships });
    const entry = join(to, "web", "dist", "index.html");
    if (!existsSync(entry)) {
      await mkdir(join(to, "web", "dist"), { recursive: true });
      await writeFile(entry, `<!doctype html><title>${id}</title><div id="root"></div>`);
    }
    return to;
  }
  async function cli(...args) {
    const { stdout } = await run(
      process.execPath,
      [join(repo, "scripts", "ext.mjs"), "--store", storeDir, ...args],
      { cwd: repo, env: { ...process.env, T3_EXTENSIONS_STORE: storeDir }, timeout: 60000 },
    );
    return stdout;
  }
  async function pack(id, ...args) {
    const file = join(dir, id + ".t3ext");
    await cli("pack", await staged(id), "--out", file, ...args);
    return file;
  }
  async function overlay() {
    const { stdout } = await run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'const { overlayId } = await import("./scripts/prebuilt.mjs"); process.stdout.write(overlayId());',
      ],
      { cwd: repo, timeout: 30000 },
    );
    assert.match(stdout, sha256);
    return stdout;
  }
  // studio-connect.json is the only file a running companion may add to the repo.
  const host = () => inventory(repo, new Set(["Frontend/studio-connect.json"]));

  async function open() {
    server = start(library, connection, undefined, undefined, undefined, { storeDir, root: repo });
    if (!server.listening) await once(server, "listening");
    for (let i = 0; i < 200 && !existsSync(connection); i++) await delay(25);
    const { url } = JSON.parse(await readFile(connection, "utf8"));
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{64}\/$/);
    const secret = url.split("/")[3];

    async function api(method, path, body) {
      const response = await fetch(url + path, {
        method,
        headers: body === undefined ? {} : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
      });
      const text = await response.text();
      const data = text ? JSON.parse(text) : null;
      if (!response.ok) {
        assert.equal(typeof data?.error, "string", `${method} ${path}: ${text}`);
        assert.equal(typeof data?.code, "string", `${method} ${path}: ${text}`);
        assert.ok(!text.includes(secret), "An error exposed the control URL");
      }
      return { status: response.status, data };
    }
    async function ok(method, path, body, status = 200) {
      const result = await api(method, path, body);
      assert.equal(result.status, status, `${method} ${path}: ${JSON.stringify(result.data)}`);
      return result.data;
    }
    async function denied(status, method, path, body) {
      const result = await api(method, path, body);
      assert.equal(result.status, status, `${method} ${path}: ${JSON.stringify(result.data)}`);
      return result.data;
    }
    async function session(extensionId, projectId) {
      const value = await ok(
        "POST",
        "sessions",
        { extensionId, viewId: extensionId + ".main", projectId },
        201,
      );
      assert.match(value.sid, uuid);
      assert.ok(value.expiresAt > Date.now());
      assert.ok(!JSON.stringify(value).includes(secret), "A session exposed the control URL");
      const call = async (method, params) =>
        (await ok("POST", `sessions/${value.sid}/rpc`, { method, params })).result;
      return {
        ...value,
        call,
        rpc: (method, route, data) => call("rpc", { method, route, data }),
      };
    }
    const summary = async (id) =>
      (await ok("GET", "extensions")).extensions.find((item) => item.id === id);
    return { url, secret, api, ok, denied, session, summary };
  }
  async function close() {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }

  return { dir, scratch, repo, storeDir, library, staged, cli, pack, overlay, host, open, close };
}

// The sandboxed iframe has an opaque origin, so its requests carry a literal null Origin.
const view = (url, init = {}) =>
  fetch(url, {
    ...init,
    headers: { Origin: "null", ...init.headers },
    signal: AbortSignal.timeout(60000),
  });
async function rejected(url, init) {
  const response = await view(url, init);
  await response.arrayBuffer();
  assert.ok([403, 404].includes(response.status), `Expected a refusal, got ${response.status}`);
}
function probe(path) {
  const { streams, format } = JSON.parse(
    execFileSync(
      "ffprobe",
      ["-v", "error", "-show_entries", "stream=codec_name:format=duration", "-of", "json", path],
      { encoding: "utf8" },
    ),
  );
  return { codecs: streams.map((s) => s.codec_name).sort(), duration: Number(format.duration) };
}
function near(actual, expected, tolerance = 0.15) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not close to ${expected}`);
}

test("Install, cut, hand off, edit, export, revoke and uninstall on one running companion", async (t) => {
  const f = await fixture(t);
  const overlay = await f.overlay();
  const host = f.host();
  const companion = await f.open();
  const { ok, denied, session, summary } = companion;

  // Nothing is enabled, and nothing is reachable.
  const capabilities = await ok("GET", "capabilities");
  assert.equal(capabilities.protocol, 2);
  assert.equal(capabilities.hostVersion, "2.0.0");
  assert.deepEqual((await ok("GET", "extensions")).extensions, []);
  assert.deepEqual((await ok("GET", "projects")).plugins, []);
  const project = await ok("POST", "projects", { name: "Launch" }, 201);
  const other = await ok("POST", "projects", { name: "Other" }, 201);
  const request = { extensionId: "clips", viewId: "clips.main", projectId: project.id };
  await denied(404, "POST", "sessions", request);

  // Clips arrives as an unsigned package over HTTP. Installing never enables native code.
  const clipsPackage = await f.pack("clips");
  const installed = await ok(
    "POST",
    "extensions/install",
    { source: "package", path: clipsPackage },
    201,
  );
  assert.equal(installed.id, "clips");
  assert.equal(installed.source, "installed");
  assert.match(installed.digest, sha256);
  assert.deepEqual(
    [installed.enabled, installed.nativeApproved, installed.status],
    [false, false, "disabled"],
  );
  await denied(403, "POST", "extensions/clips/enable", { digest: installed.digest });
  await denied(409, "POST", "extensions/clips/enable", {
    allowNative: true,
    digest: "0".repeat(64),
  });
  assert.equal((await summary("clips")).enabled, false);
  const enabled = await ok("POST", "extensions/clips/enable", {
    allowNative: true,
    digest: installed.digest,
  });
  assert.deepEqual([enabled.enabled, enabled.nativeApproved], [true, true]);
  assert.ok((await ok("GET", "capabilities")).revision > capabilities.revision);

  // Studio arrives through the CLI, which finds the same running companion.
  const studioPackage = await f.pack("studio");
  await f.cli("install", studioPackage);
  assert.equal((await summary("studio")).enabled, false);
  await assert.rejects(f.cli("enable", "studio"));
  await f.cli("enable", "studio", "--allow-native");
  assert.equal((await summary("studio")).enabled, true);
  assert.match(await f.cli("list"), /clips[\s\S]*studio|studio[\s\S]*clips/);

  // The scoped page never learns the control URL.
  const clips = await session("clips", project.id);
  const page = await view(clips.entryUrl);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /^text\/html/);
  const csp = page.headers.get("content-security-policy");
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /sandbox allow-scripts(?:;|$)/);
  assert.ok(!(csp + (await page.text())).includes(companion.secret));
  await rejected(new URL("../server/index.mjs", clips.entryUrl));
  await rejected(new URL("../plugin.json", clips.entryUrl));
  assert.equal((await view(companion.url + "extensions")).status, 403);

  // A real upload through a single-use grant. The job blocks lifecycle changes while it streams.
  const video = join(f.dir, "input.mp4");
  execFileSync("ffmpeg", [
    "-nostdin",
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
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    video,
  ]);
  const bytes = await readFile(video);
  const settings = encodeURIComponent(JSON.stringify({ start: 0, length: 1, count: 2 }));
  const grant = await clips.call("resource.uploadUrl", {
    route: "upload/" + settings,
    size: bytes.length,
    contentType: "video/mp4",
  });
  assert.ok(!grant.url.includes(companion.secret));
  const gate = Promise.withResolvers();
  const half = Math.floor(bytes.length / 2);
  const upload = view(grant.url, {
    method: "POST",
    duplex: "half",
    headers: { "Content-Type": "video/mp4", "Content-Length": String(bytes.length) },
    body: (async function* () {
      yield bytes.subarray(0, half);
      await gate.promise;
      yield bytes.subarray(half);
    })(),
  });
  try {
    for (let i = 0; i < 200 && !(await clips.rpc("GET", "state")).job; i++) await delay(25);
    assert.equal((await clips.rpc("GET", "state")).job.stage, "Importing");
    const busy = await denied(409, "POST", "extensions/clips/disable", {});
    assert.equal(busy.code, "EXTENSION_BUSY");
  } finally {
    gate.resolve();
    // Keep a failed upload from surfacing as an unrelated unhandled rejection.
    upload.catch(() => {});
  }
  const uploaded = await upload;
  assert.equal(uploaded.status, 200, await uploaded.clone().text());
  const batch = await uploaded.json();
  assert.deepEqual(
    batch.clips.map((c) => [c.name, c.start, c.duration]),
    [
      ["clip-1.mp4", 0, 1],
      ["clip-2.mp4", 1, 1],
    ],
  );
  await rejected(grant.url, {
    method: "POST",
    headers: { "Content-Type": "video/mp4" },
    body: bytes,
  });
  assert.deepEqual(
    (await clips.rpc("GET", "state")).batches.map((b) => b.id),
    [batch.id],
  );

  // Seeking: each range returns exactly the bytes on disk.
  const cutFile = join(project.path, "Clips", batch.id, "clip-2.mp4");
  const cut = await readFile(cutFile);
  near(probe(cutFile).duration, 1);
  const resource = `video/${batch.id}/clip-2.mp4`;
  const clipUrl = clips.resourceBase + resource;
  assert.equal(await clips.call("resource.url", { route: resource }), clipUrl);
  const full = await view(clipUrl);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("accept-ranges"), "bytes");
  assert.equal(full.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), cut);
  const head = await view(clipUrl, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), String(cut.length));
  const last = cut.length - 1;
  for (const [range, from, to] of [
    ["bytes=10-99", 10, 99],
    ["bytes=1000-", 1000, last],
    ["bytes=-64", cut.length - 64, last],
  ]) {
    const part = await view(clipUrl, { headers: { Range: range } });
    assert.equal(part.status, 206, range);
    assert.equal(part.headers.get("content-range"), `bytes ${from}-${to}/${cut.length}`);
    assert.equal(part.headers.get("content-length"), String(to - from + 1));
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), cut.subarray(from, to + 1));
  }
  const beyond = await view(clipUrl, { headers: { Range: `bytes=${cut.length}-` } });
  assert.equal(beyond.status, 416);
  assert.equal(beyond.headers.get("content-range"), `bytes */${cut.length}`);
  await beyond.arrayBuffer();

  // Handoff reaches Studio in the same project only.
  const asset = await clips.rpc("POST", `to-studio/${batch.id}/clip-2.mp4`);
  assert.match(asset.id, uuid);
  const studio = await session("studio", project.id);
  const opened = await studio.rpc("GET", "state/" + studio.sid);
  assert.deepEqual(
    opened.assets.map((a) => [a.id, a.name]),
    [[asset.id, "clip-2.mp4"]],
  );
  assert.deepEqual(opened.cut.clips, []);
  const elsewhere = await session("studio", other.id);
  assert.deepEqual((await elsewhere.rpc("GET", "state/" + elsewhere.sid)).assets, []);
  const preview = `media/${asset.id}/preview.mp4`;
  const seek = await view(studio.resourceBase + preview, { headers: { Range: "bytes=0-31" } });
  assert.equal(seek.status, 206);
  assert.equal((await seek.arrayBuffer()).byteLength, 32);
  // Another project, and another extension's token, cannot read it.
  await rejected(elsewhere.resourceBase + preview);
  await rejected(clips.resourceBase + preview);

  // Edit, with stale revisions refused.
  const edit = { ratio: "16:9", clips: [{ asset: asset.id, start: 0.1, end: 0.9, volume: 1 }] };
  const saved = await studio.rpc("POST", "save", { revision: opened.revision, cut: edit });
  assert.deepEqual(saved.cut, edit);
  const stale = await companion.api("POST", `sessions/${studio.sid}/rpc`, {
    method: "rpc",
    params: { method: "POST", route: "save", data: { revision: opened.revision, cut: edit } },
  });
  assert.equal(stale.status, 409);

  // Share a scene, then let an agent edit it once MCP is approved for this exact digest.
  const shared = await studio.rpc("POST", "share", {
    view: studio.sid,
    time: 0.2,
    revision: saved.revision,
  });
  assert.deepEqual([...Buffer.from(shared.image, "base64").subarray(0, 2)], [0xff, 0xd8]);
  const tool = (name, args = {}) => ({ name, arguments: { scene: shared.scene, ...args } });
  const { digest } = await summary("studio");
  await denied(403, "GET", "mcp/studio/tools");
  await denied(403, "POST", "mcp/studio/call", tool("studio_scene"));
  // The webview cannot reach the agent entry point, approved or not.
  const agent = {
    method: "rpc",
    params: {
      method: "POST",
      route: "agent",
      data: { tool: "studio_scene", scene: shared.scene },
    },
  };
  const refused = await companion.api("POST", `sessions/${studio.sid}/rpc`, agent);
  assert.ok([400, 403, 404].includes(refused.status), JSON.stringify(refused));
  assert.equal(
    (await ok("POST", "extensions/studio/mcp", { approved: true, digest })).mcpApproved,
    true,
  );
  const { tools } = await ok("GET", "mcp/studio/tools");
  assert.ok(tools.some((item) => item.name === "studio_edit"));
  const scene = await ok("POST", "mcp/studio/call", tool("studio_scene"));
  assert.equal(JSON.parse(scene.content[0].text).asset.id, asset.id);
  await ok("POST", "mcp/studio/call", tool("studio_edit", { end: 0.7 }));
  const edited = await studio.rpc("GET", "state/" + studio.sid);
  assert.equal(edited.cut.clips[0].end, 0.7);
  // The edit seeks the view that shared the scene, so the share was bound to this session.
  assert.equal(edited.transport.action, "seek");
  await ok("POST", "extensions/studio/mcp", { approved: false, digest });
  await denied(403, "POST", "mcp/studio/call", tool("studio_scene"));

  // Export the agent's cut.
  const job = await studio.rpc("POST", "export-start", {
    revision: edited.revision,
    settings: { name: "Launch", size: 720, fps: "30", quality: "small", sound: true },
  });
  let output;
  for (let i = 0; i < 600; i++) {
    ({ output } = await studio.rpc("GET", "state/" + studio.sid));
    if (output.stage !== "rendering") break;
    await delay(50);
  }
  assert.equal(output.id, job.id);
  assert.equal(output.stage, "complete", output.error);
  assert.ok(output.path.startsWith(project.path + "/"), output.path);
  const rendered = probe(output.path);
  assert.deepEqual(rendered.codecs, ["aac", "h264"]);
  near(rendered.duration, 0.6);

  // Closing a view revokes its token and its scenes, not its siblings.
  await ok("DELETE", "sessions/" + elsewhere.sid, undefined, 204);
  await rejected(elsewhere.entryUrl);
  await denied(404, "POST", `sessions/${elsewhere.sid}/rpc`, {
    method: "rpc",
    params: { method: "GET", route: "state" },
  });
  assert.equal((await view(studio.resourceBase + preview, { method: "HEAD" })).status, 200);

  // Remove Clips while its view is open. Its project data stays byte for byte.
  const data = inventory(project.path);
  assert.ok(data[`Clips/${batch.id}/clip-2.mp4`]);
  const disabled = await ok("POST", "extensions/clips/disable", { drain: true });
  assert.deepEqual([disabled.enabled, disabled.status], [false, "disabled"]);
  await rejected(clips.entryUrl);
  await rejected(clipUrl);
  await denied(404, "POST", "sessions", request);
  assert.equal((await studio.rpc("GET", "state/" + studio.sid)).revision, edited.revision);
  const removed = await ok("DELETE", "extensions/clips");
  assert.equal(removed.removed, true);
  assert.equal(await summary("clips"), undefined);
  assert.equal(existsSync(join(f.storeDir, "installed", "clips", installed.version)), false);
  assert.deepEqual(inventory(project.path), data);
  assert.equal((await view(studio.resourceBase + preview, { method: "HEAD" })).status, 200);

  // Reinstalling the same package finds the old batch.
  const again = await ok(
    "POST",
    "extensions/install",
    { source: "package", path: clipsPackage },
    201,
  );
  assert.deepEqual([again.digest, again.enabled], [installed.digest, false]);
  await ok("POST", "extensions/clips/enable", { allowNative: true, digest: again.digest });
  const back = await session("clips", project.id);
  assert.deepEqual(
    (await back.rpc("GET", "state")).batches.map((b) => b.id),
    [batch.id],
  );

  await f.cli("disable", "clips");
  await f.cli("uninstall", "clips");
  await f.cli("disable", "studio", "--drain");
  await rejected(studio.entryUrl);
  await f.cli("uninstall", "studio");
  assert.deepEqual((await ok("GET", "extensions")).extensions, []);
  assert.deepEqual(inventory(project.path), data);

  // None of that rebuilt, modified or restarted the host.
  assert.equal((await ok("GET", "capabilities")).protocol, 2);
  assert.equal(await f.overlay(), overlay);
  assert.deepEqual(f.host(), host);
  await f.close();
  assert.deepEqual(
    (await readdir(f.scratch)).filter((name) => name.startsWith("t3e-")),
    [],
  );
});

test("A tampered signed package never installs, and a restart keeps the installed set", async (t) => {
  const f = await fixture(t);
  const keys = generateKeyPairSync("ed25519");
  const key = join(f.dir, "release.pem");
  await writeFile(key, keys.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  // The fixture repo trusts this key instead of the real release key.
  await writeFile(
    join(f.repo, "integration", "release-public.pem"),
    keys.publicKey.export({ type: "spki", format: "pem" }),
  );
  const file = await f.pack("clips", "--sign-key", key);
  const { release, signature } = JSON.parse(await readFile(file + ".sig.json", "utf8"));
  const archive = await readFile(file);
  assert.deepEqual(Object.keys(release), ["format", "kind", "id", "version", "sha256", "bytes"]);
  assert.deepEqual(
    [release.kind, release.id, release.bytes],
    ["extension", "clips", archive.length],
  );
  assert.equal(Buffer.from(signature, "base64").length, 64);

  // Same length and a valid old signature, but one byte differs.
  const bad = join(f.dir, "bad-" + basename(file));
  const changed = Buffer.from(archive);
  changed[changed.length >> 1] ^= 1;
  await writeFile(bad, changed);
  await cp(file + ".sig.json", bad + ".sig.json");
  await assert.rejects(f.cli("install", bad));
  assert.equal(existsSync(join(f.storeDir, "installed", "clips")), false);

  // With no companion running, the CLI writes the store itself.
  await f.cli("install", file);
  await f.cli("enable", "clips", "--allow-native");
  let companion = await f.open();
  const first = await companion.summary("clips");
  assert.deepEqual(
    [first.enabled, first.version, first.nativeApproved],
    [true, release.version, true],
  );
  const { entryUrl } = await companion.session("clips", "default");
  assert.equal((await view(entryUrl)).status, 200);
  await companion.denied(400, "POST", "extensions/install", { source: "package", path: bad });
  assert.equal((await companion.summary("clips")).digest, first.digest);
  await f.close();

  companion = await f.open();
  const second = await companion.summary("clips");
  assert.deepEqual([second.enabled, second.digest], [true, first.digest]);
});
