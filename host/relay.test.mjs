import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostError } from "./errors.mjs";
import { createRelay } from "./relay.mjs";
import { readBody } from "./server.mjs";

const hex = (bytes) => randomBytes(bytes).toString("hex");
const share = () => ({ key: hex(32), scene: hex(16), owner: hex(32) });

async function relayCall({ port, token }, action, body, { signal, headers } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/v1/${token}/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
    redirect: "error",
    signal: signal ?? AbortSignal.timeout(30_000),
  });
  return { status: response.status, data: await response.json() };
}

const reply = (value) => ({ content: [{ type: "text", text: value }] });
const binding = { libraryId: "0123456789abcdef", projectId: "default", viewId: "studio.main" };

// Time moves only when a test ticks it, so a slow machine cannot expire a poll, lease or call.
const clock = (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  return t.mock.timers;
};

async function relay(t, limits) {
  const storeDir = await mkdtemp(join(tmpdir(), "t3-relay-"));
  const approval = { digest: "one" };
  const handled = new EventEmitter();
  const service = createRelay({
    storeDir,
    limits,
    async read(req, limit) {
      const body = await readBody(req, limit);
      // Reported once the relay has acted on the request, after the action has run.
      setImmediate(() => handled.emit(req.url.split("/")[3], req));
      return body;
    },
    approval() {
      if (!approval.digest) throw new HostError(409, "Approve Studio first.", "MCP_NOT_APPROVED");
      return approval;
    },
  });
  t.after(async () => {
    await service.close();
    await rm(storeDir, { recursive: true, force: true });
  });
  await service.start();
  const bridge = service.capability();
  const call = (action, body, options) => relayCall(bridge, action, body, options);
  const ok = async (action, body) => {
    const { status, data } = await call(action, body);
    assert.equal(status, 200, `${action}: ${JSON.stringify(data)}`);
    return data;
  };
  const open = async () => {
    const route = share();
    await ok("register", route);
    return route;
  };
  // Call right after sending the request, before the relay can have read it. Gives the request.
  const arrived = async (action) => (await once(handled, action))[0];
  // A poll with nothing to hand out returns when its window closes.
  const idle = async (route) => {
    const pending = call("poll", route);
    await arrived("poll");
    t.mock.timers.tick(limits.poll);
    const { status, data } = await pending;
    assert.equal(status, 200, `poll: ${JSON.stringify(data)}`);
    return data;
  };
  return { storeDir, approval, service, bridge, call, ok, open, arrived, idle };
}
const code = (expected) => (error) => {
  assert.equal(error.code, expected);
  return true;
};

function raw(bridge, { path = `/v1/${bridge.token}/lookup`, method = "POST", headers }) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: bridge.port, path, method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, data }));
    });
    req.on("error", reject);
    req.end(method === "POST" ? '{"keys":[]}' : undefined);
  });
}

test("Only the desktop app with the relay's own token is answered", async (t) => {
  const { bridge, call } = await relay(t);
  const host = "127.0.0.1:" + bridge.port;
  const status = async (options) => (await raw(bridge, options)).status;
  assert.equal(await status({ headers: { host } }), 200);
  // T3 forwards a local port, so the port in Host can differ.
  assert.equal(await status({ headers: { host: "localhost:4" } }), 200);
  for (const bad of ["evil.example:" + bridge.port, "127.0.0.1.evil.example:1", "10.0.0.2:80"])
    assert.equal(await status({ headers: { host: bad } }), 403);
  for (const origin of ["https://evil.example", "null", "http://" + host])
    assert.equal(await status({ headers: { host, origin } }), 403);
  const app = await raw(bridge, { headers: { host, origin: "t3code-dev://app" } });
  assert.equal(app.headers["access-control-allow-origin"], "t3code-dev://app");
  assert.equal(await status({ method: "OPTIONS", headers: { host } }), 204);

  const wrong = await raw(bridge, { path: `/v1/${"0".repeat(64)}/lookup`, headers: { host } });
  assert.deepEqual(JSON.parse(wrong.data), { error: "Denied.", code: "DENIED" });
  assert.equal(await status({ path: "/", headers: { host } }), 403);
  assert.equal(await status({ path: `/v2/${bridge.token}/lookup`, headers: { host } }), 403);
  assert.equal(await status({ method: "GET", headers: { host } }), 405);
  assert.equal((await call("constructor", {})).status, 404);
  assert.equal((await call("lookup/more", {})).status, 404);
  assert.equal((await call("lookup", "{")).status, 400);
  assert.equal((await call("lookup", "[]")).status, 400);
  assert.equal((await call("lookup", { keys: [], pad: "x".repeat(70_000) })).status, 413);
});

test("Bindings hold ids only, persist privately and stay bounded", async (t) => {
  const { storeDir, call, ok, service } = await relay(t);
  const { key } = share();
  await ok("bind", { key, binding: { ...binding, path: "/Users/someone", title: "Secret" } });
  assert.deepEqual(await ok("lookup", { keys: [key, share().key] }), {
    bindings: { [key]: binding },
  });
  const file = join(storeDir, "thread-tools.json");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(file, "utf8"), /someone|Secret/);

  for (const bad of [
    { key: "environment:thread", binding },
    { key, binding: { ...binding, projectId: "../other" } },
    { key, binding: { ...binding, viewId: undefined } },
    { key },
  ])
    assert.equal((await call("bind", bad)).status, 400);
  assert.equal((await call("lookup", { keys: Array(101).fill(key) })).status, 400);
  assert.equal((await call("lookup", { keys: ["__proto__"] })).status, 400);
  await ok("bind", { key, binding: null });
  assert.deepEqual(await ok("lookup", { keys: [key] }), { bindings: {} });

  // A full file refuses new threads but still accepts changes to the ones it has.
  await service.close();
  const many = Array.from({ length: 5000 }, () => [share().key, binding]);
  const seeded = await relay(t);
  const seededFile = join(seeded.storeDir, "thread-tools.json");
  await writeFile(seededFile, JSON.stringify({ version: 1, bindings: Object.fromEntries(many) }));
  assert.equal((await seeded.call("bind", { key, binding })).data.code, "TOO_MANY_BINDINGS");
  await seeded.ok("bind", { key: many[0][0], binding: { ...binding, projectId: "other" } });
  await seeded.ok("bind", { key: many[1][0], binding: null });
  await seeded.ok("bind", { key, binding });

  const damaged = await relay(t);
  await writeFile(join(damaged.storeDir, "thread-tools.json"), "{");
  await damaged.ok("bind", { key, binding });
  assert.deepEqual((await readdir(damaged.storeDir)).sort(), [
    "bridge.json",
    "thread-tools.json",
    "thread-tools.json.damaged",
  ]);
});

test("A file error does not reveal a path", async (t) => {
  const { storeDir, call } = await relay(t);
  await rm(storeDir, { recursive: true });
  await writeFile(storeDir, "");
  const { status, data } = await call("bind", { key: share().key, binding });
  assert.deepEqual([status, data.error], [500, "The request failed."]);
});

test("Each call is handed out once and only its owner can answer it", async (t) => {
  clock(t);
  const { service, call, ok, open, arrived, idle } = await relay(t, { poll: 200 });
  assert.equal(service.submit("studio_scene", { scene: share().scene }), undefined);
  assert.equal(service.submit("studio_scene", {}), undefined);
  const route = await open();
  const { scene, owner } = route;
  await ok("register", route);
  assert.equal((await call("register", { ...route, owner: share().owner })).status, 409);
  assert.equal((await call("register", { ...route, key: share().key })).status, 409);
  const stranger = { scene, owner: share().owner };
  for (const action of ["poll", "finish", "revoke"])
    assert.equal((await call(action, stranger)).data.code, "SHARE_ENDED");

  const result = service.submit("studio_edit", { scene, end: 1 });
  const { job } = await ok("poll", route);
  assert.deepEqual(job, { id: job.id, name: "studio_edit", arguments: { scene, end: 1 } });
  const again = new AbortController();
  const empty = call("poll", route, { signal: again.signal }).catch(() => "aborted");
  const { socket } = await arrived("poll");
  assert.equal((await call("finish", { ...stranger, id: job.id, result: reply("x") })).status, 410);
  for (const bad of [
    {},
    { result: reply("x"), error: "both" },
    { result: { content: [] } },
    { result: { content: [{ type: "resource", uri: "file:///etc/passwd" }] } },
    { result: { content: [{ type: "image", mimeType: "text/html", data: "aa" }] } },
    { error: { message: "x" } },
  ])
    assert.equal((await call("finish", { scene, owner, id: job.id, ...bad })).status, 400);
  await ok("finish", { scene, owner, id: job.id, result: { ...reply("done"), extra: 1 } });
  assert.deepEqual(await result, reply("done"));
  assert.equal(
    (await call("finish", { scene, owner, id: job.id, result: reply("x") })).data.code,
    "JOB_EXPIRED",
  );
  // The relay watches the response on this socket, so it has dropped the abandoned poll once the
  // socket reports the close. A call submitted after that waits for the next poll.
  const closed = once(socket, "close");
  again.abort();
  assert.equal(await empty, "aborted");
  await closed;

  // Finishing with a large frame works, beyond the limit for other requests.
  const frame = service.submit("studio_frame", { scene });
  const { job: second } = await ok("poll", route);
  const image = { type: "image", mimeType: "image/jpeg", data: "a".repeat(2_000_000) };
  await ok("finish", { scene, owner, id: second.id, result: { content: [image] } });
  assert.equal((await frame).content[0].data.length, 2_000_000);

  const refused = assert.rejects(service.submit("studio_edit", { scene }), {
    code: "TOOL_FAILED",
    message: "Line one line two",
  });
  const { job: third } = await ok("poll", route);
  await ok("finish", { scene, owner, id: third.id, error: "Line one\nline two" });
  await refused;
  assert.equal(new Set([job.id, second.id, third.id]).size, 3);
  // No call is handed out again, including the one submitted while a poll was abandoned.
  assert.deepEqual(await idle(route), { job: null });
});

test("A new poll replaces the old one, and an empty poll returns", async (t) => {
  clock(t);
  const { service, call, open, arrived, idle } = await relay(t, { poll: 200 });
  const route = await open();
  assert.deepEqual(await idle(route), { job: null });
  const old = call("poll", route);
  await arrived("poll");
  const current = call("poll", route);
  assert.equal((await old).data.code, "POLL_REPLACED");
  void service.submit("studio_scene", { scene: route.scene }).catch(() => {});
  assert.equal((await current).data.job.name, "studio_scene");
  // The same call is never handed out again.
  assert.deepEqual(await idle(route), { job: null });
});

test("Calls without an answer fail and say whether an edit may have been applied", async (t) => {
  const time = clock(t);
  const { service, call, ok, open } = await relay(t, { pickup: 150, answer: 400 });
  const route = await open();
  const { scene, owner } = route;
  const unclaimed = assert.rejects(
    service.submit("studio_edit", { scene }),
    (error) => code("RELAY_UNAVAILABLE")(error) && /Nothing was changed/.test(error.message),
  );
  time.tick(150);
  await unclaimed;
  const late = service.submit("studio_edit", { scene });
  const rejected = assert.rejects(
    late,
    (error) => code("RESULT_UNKNOWN")(error) && /may already be applied/.test(error.message),
  );
  const { job } = await ok("poll", route);
  time.tick(400);
  await rejected;
  assert.equal(
    (await call("finish", { scene, owner, id: job.id, result: reply("late") })).data.code,
    "JOB_EXPIRED",
  );

  // An agent that has gone does not start an edit.
  const gone = new AbortController();
  const cancelled = service.submit("studio_edit", { scene }, gone.signal);
  gone.abort();
  await assert.rejects(cancelled, code("RELAY_UNAVAILABLE"));

  const queued = Array.from({ length: 16 }, () => service.submit("studio_scene", { scene }));
  const settled = Promise.allSettled(queued);
  await assert.rejects(async () => service.submit("studio_scene", { scene }), /busy/);
  await ok("revoke", { scene, owner });
  assert.ok((await settled).every((item) => item.reason?.code === "RELAY_UNAVAILABLE"));
  assert.throws(() => service.submit("studio_scene", { scene }), code("SHARE_ENDED"));
});

test("Shares end by lease, total life, approval and count", async (t) => {
  const time = clock(t);
  const short = await relay(t, { lease: 300, life: 1000, poll: 100 });
  const idle = await short.open();
  const kept = await short.open();
  for (let i = 0; i < 6; i++) assert.deepEqual(await short.idle(kept), { job: null });
  // At 600 ms the unpolled share has outlived its lease, well inside its total life.
  assert.equal((await short.call("poll", idle)).data.code, "SHARE_ENDED");
  assert.equal((await short.call("register", idle)).data.code, "SHARE_ENDED");
  // The last poll starts at 800 ms, so its lease would run to 1100 ms.
  for (let i = 0; i < 3; i++) assert.deepEqual(await short.idle(kept), { job: null });
  time.tick(50);
  short.service.submit("studio_scene", kept).catch(() => {});
  // At 1050 ms only the total life has run out.
  time.tick(100);
  assert.throws(() => short.service.submit("studio_scene", kept), code("SHARE_ENDED"));

  // A client that is busy with a call keeps its lease until the call must be answered.
  const slow = await relay(t, { lease: 150, answer: 5000 });
  const working = await slow.open();
  const result = slow.service.submit("studio_edit", { scene: working.scene });
  const { job } = await slow.ok("poll", working);
  time.tick(400);
  await slow.ok("finish", { ...working, id: job.id, result: reply("done") });
  assert.deepEqual(await result, reply("done"));

  const { approval, service, call, ok, open, arrived } = await relay(t);
  const changed = await open();
  const pending = service.submit("studio_edit", { scene: changed.scene });
  const lost = assert.rejects(pending, code("RESULT_UNKNOWN"));
  const { job: open1 } = await ok("poll", changed);
  approval.digest = "two";
  const finish = { ...changed, id: open1.id, result: reply("x") };
  assert.equal((await call("finish", finish)).data.code, "SHARE_ENDED");
  await lost;
  const waiting = call("poll", await open());
  await arrived("poll");
  approval.digest = null;
  service.recheck();
  assert.equal((await waiting).data.code, "MCP_NOT_APPROVED");
  assert.equal((await call("register", share())).data.code, "MCP_NOT_APPROVED");

  approval.digest = "two";
  const { key } = share();
  for (let i = 0; i < 8; i++) await ok("register", { ...share(), key });
  assert.equal((await call("register", { ...share(), key })).data.code, "TOO_MANY_SHARES");
  for (let i = 0; i < 24; i++) await ok("register", share());
  assert.equal((await call("register", share())).data.code, "TOO_MANY_SHARES");
});

test("Closing removes only this companion's bridge file", async (t) => {
  const { storeDir, service, bridge } = await relay(t);
  const file = join(storeDir, "bridge.json");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), bridge);
  const other = JSON.stringify({ ...bridge, token: "f".repeat(64) });
  await writeFile(file, other);
  await service.close();
  assert.equal(service.capability(), undefined);
  assert.equal(await readFile(file, "utf8"), other);

  const early = await relay(t);
  await early.service.close();
  await early.service.start();
  assert.equal(existsSync(join(early.storeDir, "bridge.json")), false);
});
