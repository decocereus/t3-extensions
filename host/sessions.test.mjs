import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createSessions } from "./sessions.mjs";
import { clip, companion, manifest, video } from "./test-fixture.mjs";

const scoped = (url, init = {}) =>
  fetch(url, { ...init, headers: { Origin: "null", ...init.headers } });
async function refused(status, url, init) {
  const response = await scoped(url, init);
  const body = await response.text();
  assert.equal(response.status, status, body);
  return response;
}

test("A view gets scoped files with a strict policy and nothing outside its web folder", async (t) => {
  const f = await companion(t, [manifest("alpha"), manifest("notes", { native: false })], {
    async prepare({ root, dir }) {
      const web = join(root, "plugins/notes/web/dist");
      await writeFile(join(dir, "outside.js"), "secret");
      await mkdir(join(web, "empty"));
    },
  });
  const { url, call, session } = await f.open();
  const secret = url.split("/")[3];
  const view = await session("notes");
  const origin = new URL(url).origin;
  const base = view.entryUrl.slice(0, view.entryUrl.indexOf("web/"));
  assert.match(base, new RegExp(`^${origin}/s/[A-Za-z0-9_-]{43}/$`));
  assert.equal(view.entryUrl, `${base}web/index.html#nonce=${view.nonce}`);
  assert.equal(view.resourceBase, base + "resource/");
  assert.equal(view.viewInstanceId, view.sid);
  assert.deepEqual(view.storage, {});

  const page = await scoped(view.entryUrl);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("access-control-allow-origin"), "*");
  assert.equal(page.headers.get("access-control-allow-credentials"), null);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.equal(page.headers.get("cross-origin-resource-policy"), "cross-origin");
  assert.deepEqual(page.headers.get("content-security-policy").split("; "), [
    "default-src 'none'",
    `script-src ${base}web/`,
    `style-src 'unsafe-inline' ${base}web/`,
    `img-src data: blob: ${base}`,
    `media-src blob: ${base}resource/`,
    `font-src ${base}web/`,
    `connect-src ${base}resource/ ${base}upload/`,
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "frame-ancestors t3code://app t3code-dev://app",
    "sandbox allow-scripts",
  ]);
  assert.ok(![...page.headers].flat().join().includes(secret));
  const script = await scoped(base + "web/assets/app.js");
  assert.match(script.headers.get("content-type"), /^text\/javascript/);
  const head = await scoped(base + "web/assets/app.js", { method: "HEAD" });
  assert.equal(head.headers.get("content-length"), "10");

  for (const path of [
    "web/%2e%2e%2f%2e%2e/plugin.json",
    "web/..%2F..%2Fplugin.json",
    "web/assets%2Fapp.js",
    "web/%252e%252e/plugin.json",
    "web/notes.txt",
    "web/assets",
    "web/",
    "web/missing.js",
    "plugin.json",
    "resource/state",
    `resource/media/${clip}/source`,
  ])
    await refused(404, base + path);
  // A link added after the store opened is still refused.
  await symlink(join(f.dir, "outside.js"), join(f.root, "plugins/notes/web/dist/link.js"));
  await refused(404, base + "web/link.js");
  await refused(405, base + "web/index.html", { method: "POST" });

  const preflight = await scoped(base + "upload/x", { method: "OPTIONS" });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, HEAD, POST, OPTIONS");
  assert.equal(preflight.headers.get("access-control-allow-headers"), "Content-Type, Range");
  const invalid = await refused(403, `${origin}/s/${"a".repeat(43)}/web/index.html`);
  assert.equal(invalid.headers.get("access-control-allow-origin"), null);
  const foreign = await refused(403, view.entryUrl, { headers: { Origin: "https://example.org" } });
  assert.equal(foreign.headers.get("access-control-allow-origin"), null);
  // An opaque origin never reaches the control routes, even with the right address.
  assert.equal((await scoped(url + "extensions")).status, 403);
  // A scoped token is not a control token.
  assert.equal((await fetch(base.replace("/s/", "/") + "extensions")).status, 403);

  const create = (value) => call("POST", "sessions", value);
  const good = { extensionId: "notes", viewId: "notes.main", projectId: "default" };
  for (const change of [
    { projectId: "missing" },
    { viewId: "alpha.main" },
    { extensionId: "missing" },
  ])
    assert.equal((await create({ ...good, ...change })).status, 404);
  assert.equal((await create({ ...good, protocol: 1 })).status, 426);
});

test("Permissions, routes and view identity are enforced for each call", async (t) => {
  const f = await companion(t, [
    manifest("alpha"),
    manifest("beta", { permissions: ["project.read"] }),
  ]);
  const { session, call, ok } = await f.open();
  const alpha = await session("alpha");
  const beta = await session("beta");

  assert.deepEqual((await alpha.post("echo", { a: 1 })).result, { a: 1 });
  const other = "f".repeat(8) + clip.slice(8);
  assert.deepEqual((await alpha.get("state/" + other)).result, { view: alpha.sid });
  assert.deepEqual((await alpha.post("echo", { view: other })).result, { view: alpha.sid });

  const rpc = async (status, view, method, params) => {
    const result = await view.rpc(method, params);
    assert.equal(result.status, status, JSON.stringify([method, params, result.data]));
    assert.equal(typeof result.data.code, "string");
  };
  await rpc(403, beta, "rpc", { method: "POST", route: "echo", data: {} });
  await rpc(403, beta, "storage.get", { key: "a" });
  await rpc(403, beta, "resource.url", { route: `video/${clip}/clip-1.mp4` });
  await rpc(403, beta, "resource.uploadUrl", { route: "import/a", size: 1, contentType: "" });
  await rpc(403, beta, "commands.execute", { command: "alpha.run" });
  await refused(403, beta.resourceBase + `video/${clip}/clip-1.mp4`);
  await rpc(403, alpha, "rpc", { method: "POST", route: "agent", data: { tool: "test_edit" } });
  for (const route of [
    "../agent",
    "agent%2f",
    "%61gent",
    "a//b",
    "",
    "a?b",
    `video/${clip}/a.mp4`,
    5,
  ])
    await rpc(400, alpha, "rpc", { method: "POST", route, data: {} });
  await rpc(400, alpha, "rpc", { method: "DELETE", route: "echo" });
  await rpc(400, alpha, "rpc", { method: "POST", route: "echo", data: [] });
  await rpc(400, alpha, "resource.url", { route: "state" });
  await rpc(404, alpha, "constructor", {});
  await rpc(404, alpha, "rpc", { method: "GET", route: "missing" });

  const run = await alpha.rpc("commands.execute", { command: "alpha.run", args: { a: 1 } });
  assert.deepEqual(run.data.result, { command: "alpha.run", args: { a: 1 }, project: "default" });
  const direct = { command: "beta.run", projectId: "default" };
  assert.equal((await ok("POST", "commands/execute", direct)).result.command, "beta.run");
  assert.equal((await call("POST", "commands/execute", { ...direct, projectId: "x" })).status, 404);

  const burst = await Promise.all(Array.from({ length: 40 }, () => alpha.get("slow")));
  assert.equal(burst.filter((item) => item.code === "TOO_MANY_CALLS").length, 8);
});

test("Storage is bounded and separate for each extension and project", async (t) => {
  const f = await companion(t, [manifest("alpha"), manifest("notes", { native: false })]);
  const { session, ok } = await f.open();
  const { id } = await ok("POST", "projects", { name: "Other" });
  const notes = await session("notes");
  const set = (key, value) => notes.rpc("storage.set", { key, value });
  assert.equal((await set("width", "320")).status, 200);
  assert.equal((await notes.rpc("storage.get", { key: "width" })).data.result, "320");
  assert.equal((await notes.rpc("storage.get", { key: "toString" })).data.result, null);
  assert.deepEqual((await session("notes")).storage, { width: "320" });
  assert.deepEqual((await session("notes", id)).storage, {});
  assert.deepEqual((await session("alpha")).storage, {});
  assert.equal((await set("k".repeat(129), "a")).status, 400);
  assert.equal((await set("big", "a".repeat(16385))).status, 413);
  assert.equal((await set("number", 5)).status, 400);
  let status = 200;
  for (let i = 0; status === 200 && i < 20; i++)
    ({ status } = await set("k" + i, "a".repeat(16000)));
  assert.equal(status, 413);
  assert.equal((await set("width", null)).status, 200);
  assert.equal((await notes.rpc("storage.get", { key: "width" })).data.result, null);
});

test("Ranges and uploads stream through the worker within their exact grant", async (t) => {
  const f = await companion(t, [manifest("alpha")]);
  const { session } = await f.open();
  const view = await session("alpha");
  const { result: url } = (await view.rpc("resource.url", { route: `video/${clip}/clip-1.mp4` }))
    .data;
  const part = await scoped(url, { headers: { Range: "bytes=-64" } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), "bytes 4936-4999/5000");
  assert.equal(part.headers.get("set-cookie"), null);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), video.subarray(-64));
  for (const Range of ["bytes=0-1,3-4", "bytes=5000-", "junk"]) {
    const bad = await refused(416, url, { headers: { Range } });
    assert.equal(bad.headers.get("content-range"), "bytes */5000");
  }
  const head = await scoped(url, { method: "HEAD" });
  assert.deepEqual([head.status, head.headers.get("content-length")], [200, "5000"]);

  const bytes = Buffer.alloc(300000, 7);
  const contentType = "video/mp4";
  const headers = { "Content-Type": contentType };
  const grant = async (size = bytes.length) =>
    (await view.rpc("resource.uploadUrl", { route: "import/a%20b.mp4", size, contentType })).data
      .result.url;
  const chunked = (body, between = () => {}) => ({
    method: "POST",
    headers,
    duplex: "half",
    body: (async function* () {
      for (let i = 0; i < body.length; i += 50000) {
        yield body.subarray(i, i + 50000);
        await between();
      }
    })(),
  });
  const first = await grant();
  const done = await scoped(first, chunked(bytes));
  assert.deepEqual(await done.json(), { size: 300000, type: contentType, name: "a b.mp4" });
  await refused(403, first, { method: "POST", headers, body: bytes });
  await refused(413, await grant(1000), { method: "POST", headers, body: bytes });
  await refused(400, await grant(bytes.length + 1), { method: "POST", headers, body: bytes });
  await refused(400, await grant(), {
    method: "POST",
    headers: { "Content-Type": "text/html" },
    body: bytes,
  });
  // Without a declared length, the byte counter stops the copy and the plugin sees an abort.
  assert.equal(existsSync(join(f.library, "aborted")), false);
  // The rest is sent only after the worker has confirmed the first chunk.
  const started = join(f.library, "started");
  // If the worker closed this socket, a late write could fail and discard its finished reply.
  assert.equal(await readFile(started, "utf8"), "keep-alive");
  await rm(started);
  const confirmed = () =>
    t.waitFor(() => assert.ok(existsSync(started)), { interval: 10, timeout: 10000 });
  await refused(413, await grant(120000), chunked(bytes, confirmed));
  const received = await t.waitFor(
    async () => {
      const text = await readFile(join(f.library, "aborted"), "utf8");
      assert.ok(text);
      return Number(text);
    },
    { interval: 10, timeout: 10000 },
  );
  assert.ok(received > 0 && received <= 120000, String(received));
});

test("Closing, disabling and expiry end a view and its streams", async (t) => {
  const f = await companion(t, [manifest("alpha"), manifest("notes", { native: false })], {
    prepare: ({ library }) => writeFile(join(library, "video"), Buffer.alloc(64 * 1024 * 1024)),
  });
  const { session, call, ok, summary } = await f.open();
  const view = await session("alpha");
  const sibling = await session("alpha");
  const notes = await session("notes");
  const media = view.resourceBase + `video/${clip}/clip-1.mp4`;
  const streaming = await scoped(media);
  const reader = streaming.body.getReader();
  await reader.read();
  assert.equal((await call("DELETE", "sessions/" + view.sid)).status, 204);
  await assert.rejects(async () => {
    while (!(await reader.read()).done);
  });
  await refused(403, media);
  assert.equal((await call("POST", `sessions/${view.sid}/renew`, {})).status, 404);
  await t.waitFor(async () => assert.deepEqual((await sibling.get("revoked")).result, [view.sid]));
  const { expiresAt } = await ok("POST", `sessions/${sibling.sid}/renew`, {});
  assert.ok(expiresAt >= sibling.expiresAt);

  await ok("POST", "extensions/alpha/disable", {});
  await refused(403, sibling.entryUrl);
  assert.equal((await scoped(notes.entryUrl)).status, 200);
  assert.equal((await summary("alpha")).status, "disabled");
});

test("Expired tokens, expired grants and changed packages are refused", async () => {
  let clock = 1;
  const extension = {
    id: "alpha",
    enabled: true,
    digest: "a",
    main: "server/index.mjs",
    web: { entry: "web/dist/index.html" },
    permissions: ["resource.upload"],
    contributes: { views: [{ id: "alpha.main" }] },
  };
  let generation = 1;
  const disposed = [];
  const sessions = createSessions({
    library: { id: "library", entries: () => [{ id: "default" }] },
    store: { resolve: () => extension, revision: () => clock, list: () => [extension] },
    runtime: {
      openProject: async () => {},
      generation: () => generation,
      disposeView: async (...args) => void disposed.push(args),
    },
    origin: () => "http://127.0.0.1:1",
    lifetime: 60,
  });
  const create = () =>
    sessions.create({ extensionId: "alpha", viewId: "alpha.main", projectId: "default" });
  const gone = { status: 404, code: "SESSION_NOT_FOUND" };
  const first = await create();
  assert.ok(sessions.renew(first.sid).expiresAt);
  await new Promise((done) => setTimeout(done, 80));
  assert.throws(() => sessions.renew(first.sid), gone);
  assert.deepEqual(disposed, [["alpha", "default", first.sid]]);
  const second = await create();
  extension.digest = "b";
  clock++;
  assert.throws(() => sessions.renew(second.sid), gone);
  const third = await create();
  generation++;
  assert.throws(() => sessions.renew(third.sid), gone);
  const fourth = await create();
  sessions.close();
  assert.throws(() => sessions.renew(fourth.sid), gone);
});
