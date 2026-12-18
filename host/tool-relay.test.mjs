// The desktop app's connection to the Tools companion on a thread's machine, against a real relay.
// Only T3's native parts are replaced: its file read, its port forwards and this computer's own
// companion address. Every companion has its own temporary store.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect as dial, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostError } from "./errors.mjs";
import { createRelay } from "./relay.mjs";
import { readBody } from "./server.mjs";
import {
  bridgeFile,
  createRelayPool,
  parseBridge,
  threadEnvironment,
  threadHash,
} from "./web/toolRelayPool.ts";

const BRIDGE = "Library/Application Support/T3 Extensions/extensions/bridge.json";
const BINDING = { libraryId: "library-1", projectId: "promo", viewId: "studio.main" };
const LINUX = "/home/agent/.t3/userdata/keybindings.json";
let unique = 0;

async function companion(t) {
  const storeDir = await mkdtemp(join(tmpdir(), "t3-tool-relay-"));
  let service;
  const self = {
    storeDir,
    async start() {
      service = createRelay({ storeDir, read: readBody, approval: () => ({ digest: "d" }) });
      await service.start();
      self.address = service.capability();
    },
    bridge: () => readFile(join(storeDir, "bridge.json"), "utf8"),
    /** Stops the companion but leaves its address behind, as a crash does. */
    async crash() {
      const bridge = await self.bridge();
      await service.close();
      await writeFile(join(storeDir, "bridge.json"), bridge);
    },
    stop: () => service.close(),
  };
  t.after(async () => {
    await service?.close();
    await rm(storeDir, { recursive: true, force: true });
  });
  await self.start();
  return self;
}

/** T3's port forwards: one TCP proxy per environment and port, shared by every window. */
function createPorts(t) {
  const open = new Map();
  const calls = [];
  const id = (environmentId, port) => `${environmentId}:${port}`;
  t.after(() => {
    for (const server of open.values()) server.close();
  });
  return {
    calls,
    has: (environmentId, port) => open.has(id(environmentId, port)),
    /** A forward the user made in T3, which Tools must never stop. */
    async byUser(environmentId, remotePort) {
      await this.bridge.open(environmentId, remotePort);
      calls.length = 0;
    },
    bridge: {
      async list() {
        return [...open.keys()].map((key) => {
          const at = key.lastIndexOf(":");
          return { environmentId: key.slice(0, at), remotePort: Number(key.slice(at + 1)) };
        });
      },
      async open(environmentId, remotePort) {
        calls.push(["open", environmentId, remotePort]);
        let server = open.get(id(environmentId, remotePort));
        if (!server) {
          server = createServer((socket) => {
            const upstream = dial(remotePort, "127.0.0.1");
            socket.pipe(upstream).pipe(socket);
            upstream.on("error", () => socket.destroy());
            socket.on("error", () => upstream.destroy());
          });
          server.listen(0, "127.0.0.1");
          await once(server, "listening");
          open.set(id(environmentId, remotePort), server);
        }
        return { localPort: server.address().port };
      },
      async stop(environmentId, remotePort) {
        calls.push(["stop", environmentId, remotePort]);
        open.get(id(environmentId, remotePort))?.close();
        open.delete(id(environmentId, remotePort));
      },
      isSameMachine: () => false,
    },
  };
}

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (k) => values.get(k) ?? null,
    setItem: (k, v) => void values.set(k, v),
    values,
  };
}

/**
 * One app window. `machines` maps environment ids to what T3 knows about them, and `files` to the
 * bridge.json text on that machine, or undefined when it is missing.
 */
function windowOf({
  machines,
  files = {},
  local,
  ports,
  storage = memoryStorage(),
  fetcher = fetch,
}) {
  const reads = [];
  const connect = createRelayPool({
    machine: (id) => machines[id] ?? null,
    async readFile(environmentId, input) {
      reads.push([environmentId, input]);
      const contents = await files[environmentId]?.();
      if (contents instanceof Error) throw contents;
      return contents === undefined
        ? { contents: "", truncated: false, exists: false }
        : { contents, truncated: false, exists: true };
    },
    localRelay: async () => local?.(),
    ports: ports.bridge,
    storage: () => storage,
    locks: navigator.locks,
    explain: (problem, label) => `${problem} ${label}`,
    fetch: fetcher,
    lingerMs: 0,
  });
  return { connect, reads, storage };
}

const remoteMachine = { label: "Agent box", own: false, keybindingsConfigPath: LINUX };
const env = () => `env-${++unique}`;
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

test("The bridge file is found in the user's home on macOS and Linux, and nowhere else", () => {
  assert.deepEqual(bridgeFile("/Users/ann/.t3/userdata/keybindings.json"), {
    cwd: "/Users/ann",
    relativePath: `/Users/ann/${BRIDGE}`,
    allowMissing: true,
  });
  assert.deepEqual(bridgeFile(LINUX), {
    cwd: "/home/agent",
    relativePath: `/home/agent/${BRIDGE}`,
    allowMissing: true,
  });
  // A layout this client does not know falls back to T3's own home.
  for (const path of [
    "",
    "/home/agent/.t3/dev/keybindings.json",
    "/home/../etc/.t3/userdata/keybindings.json",
    "C:\\Users\\ann\\.t3\\userdata\\keybindings.json",
    "relative/.t3/userdata/keybindings.json",
  ])
    assert.deepEqual(bridgeFile(path), {
      cwd: "~",
      relativePath: `~/${BRIDGE}`,
      allowMissing: true,
    });
});

test("Only a well-formed address is used", () => {
  const token = "a".repeat(64);
  assert.deepEqual(parseBridge(JSON.stringify({ version: 1, port: 4000, token })), {
    port: 4000,
    token,
  });
  for (const bad of [
    "",
    "not json",
    "[]",
    JSON.stringify({ version: 2, port: 4000, token }),
    JSON.stringify({ version: 1, port: 0, token }),
    JSON.stringify({ version: 1, port: 65_536, token }),
    JSON.stringify({ version: 1, port: 4000.5, token }),
    JSON.stringify({ version: 1, port: "4000", token }),
    JSON.stringify({ version: 1, port: 4000, token: "A".repeat(64) }),
    JSON.stringify({ version: 1, port: 4000, token: "a".repeat(63) }),
    JSON.stringify({ version: 1, port: 4000, token, padding: "x".repeat(1024) }),
  ])
    assert.equal(parseBridge(bad), null, bad);
});

test("Thread keys name their environment, and a key with a path never does", async () => {
  assert.equal(threadEnvironment("env-a:thread-1"), "env-a");
  for (const bad of [
    "",
    "env-a",
    ":thread",
    "env-a:",
    "env/a:t",
    "env-a:t/1",
    "env a:t",
    "a:b:c/d",
  ])
    assert.equal(threadEnvironment(bad), null, bad);
  assert.equal(
    await threadHash("env-a:thread-1"),
    createHash("sha256").update("env-a:thread-1", "utf8").digest("hex"),
  );
});

test("A remote thread reads only the bridge file there, and its threads share one forward", async (t) => {
  const agent = await companion(t);
  const ports = createPorts(t);
  const id = env();
  const { connect, reads } = windowOf({
    machines: { [id]: remoteMachine },
    files: { [id]: agent.bridge },
    ports,
  });

  const one = await connect(`${id}:thread-1`);
  const two = await connect(`${id}:thread-2`);
  assert.equal(one.remote, true);
  assert.equal(one.label, "Agent box");
  assert.deepEqual(reads, [[id, bridgeFile(LINUX)]]);
  assert.deepEqual(ports.calls, [["open", id, agent.address.port]]);

  const key = await threadHash(`${id}:thread-1`);
  assert.deepEqual(await one.request("bind", { key, binding: BINDING }), { ok: true });
  assert.deepEqual(await two.request("lookup", { keys: [key] }), { bindings: { [key]: BINDING } });

  one.release();
  await settle();
  assert.ok(ports.has(id, agent.address.port), "another thread still uses the forward");
  two.release();
  await t.waitFor(() => assert.equal(ports.has(id, agent.address.port), false));
  await assert.rejects(two.request("lookup", { keys: [] }), { code: "OFFLINE" });
});

test("A forward the user made stays open after Tools is done with it", async (t) => {
  const agent = await companion(t);
  const ports = createPorts(t);
  const id = env();
  await ports.byUser(id, agent.address.port);
  const { connect } = windowOf({
    machines: { [id]: remoteMachine },
    files: { [id]: agent.bridge },
    ports,
  });

  const relay = await connect(`${id}:thread`);
  assert.deepEqual(await relay.request("lookup", { keys: [] }), { bindings: {} });
  relay.release();
  await settle();
  assert.ok(ports.has(id, agent.address.port));
  assert.ok(!ports.calls.some(([call]) => call === "stop"));
});

test("Windows share a forward, and only the last one to leave stops it", async (t) => {
  const agent = await companion(t);
  const ports = createPorts(t);
  const id = env();
  const storage = memoryStorage();
  const options = {
    machines: { [id]: remoteMachine },
    files: { [id]: agent.bridge },
    ports,
    storage,
  };
  const first = await windowOf(options).connect(`${id}:a`);
  const second = await windowOf(options).connect(`${id}:b`);

  first.release();
  await settle();
  assert.ok(ports.has(id, agent.address.port));
  await second.request("lookup", { keys: [] });
  second.release();
  await t.waitFor(() => assert.equal(ports.has(id, agent.address.port), false));
});

test("On this computer the thread uses the local companion without a file read or a forward", async (t) => {
  const local = await companion(t);
  const ports = createPorts(t);
  const id = env();
  const { connect, reads } = windowOf({
    machines: { [id]: { label: "This Mac", own: true, keybindingsConfigPath: "" } },
    local: () => local.address,
    ports,
  });
  const relay = await connect(`${id}:thread`);
  assert.equal(relay.remote, false);
  assert.deepEqual(await relay.request("lookup", { keys: [] }), { bindings: {} });
  relay.release();
  assert.deepEqual(reads, []);
  assert.deepEqual(ports.calls, []);

  const none = windowOf({
    machines: { [id]: { label: "This Mac", own: true, keybindingsConfigPath: "" } },
    local: () => undefined,
    ports,
  });
  await assert.rejects(none.connect(`${id}:thread`), { code: "NOT_RUNNING" });
});

test("A remote environment that leads back to this computer is used without a forward", async (t) => {
  const local = await companion(t);
  const ports = createPorts(t);
  const id = env();
  const { connect } = windowOf({
    machines: { [id]: remoteMachine },
    files: { [id]: local.bridge },
    local: () => local.address,
    ports,
  });
  const relay = await connect(`${id}:thread`);
  assert.equal(relay.remote, false);
  relay.release();
  assert.deepEqual(ports.calls, []);
});

test("A machine that cannot be used fails before any read, forward or request", async (t) => {
  const ports = createPorts(t);
  const id = env();
  const requests = [];
  const { connect, reads } = windowOf({
    machines: {
      [id]: { ...remoteMachine, problem: "UNSUPPORTED" },
      [`${id}-denied`]: { ...remoteMachine, problem: "FORBIDDEN" },
      [`${id}-down`]: { ...remoteMachine, problem: "OFFLINE" },
    },
    ports,
    fetcher: (...request) => (requests.push(request), fetch(...request)),
  });
  await assert.rejects(connect(`${id}:t`), {
    code: "UNSUPPORTED",
    message: "UNSUPPORTED Agent box",
  });
  await assert.rejects(connect(`${id}-denied:t`), { code: "FORBIDDEN" });
  await assert.rejects(connect(`${id}-down:t`), { code: "OFFLINE" });
  await assert.rejects(connect(`${id}-unknown:t`), { code: "OFFLINE" });
  await assert.rejects(connect("not a thread"), { code: "INVALID_THREAD" });
  assert.deepEqual([reads, ports.calls, requests], [[], [], []]);
});

test("Without a running companion nothing claims to be connected", async (t) => {
  const agent = await companion(t);
  const ports = createPorts(t);
  const id = env();
  const files = {
    [`${id}-missing`]: async () => undefined,
    [`${id}-damaged`]: async () => '{"version":1,"port":',
    [`${id}-unreadable`]: async () => new Error("/home/agent/secret path"),
    [`${id}-crashed`]: agent.bridge,
  };
  const machines = Object.fromEntries(Object.keys(files).map((key) => [key, remoteMachine]));
  const { connect } = windowOf({ machines, files, ports });

  await assert.rejects(connect(`${id}-missing:t`), { code: "NOT_RUNNING" });
  await assert.rejects(connect(`${id}-damaged:t`), { code: "NOT_RUNNING" });
  const unreadable = await connect(`${id}-unreadable:t`).catch((error) => error);
  assert.equal(unreadable.code, "OFFLINE");
  assert.ok(!unreadable.message.includes("secret"));

  // The companion stopped without removing its address.
  await agent.crash();
  await assert.rejects(connect(`${id}-crashed:t`), { code: "OFFLINE" });
  await t.waitFor(() => assert.equal(ports.has(`${id}-crashed`, agent.address.port), false));
});

test("A failed forward reports the machine as offline and leaves nothing behind", async (t) => {
  const agent = await companion(t);
  const ports = createPorts(t);
  const id = env();
  const storage = memoryStorage();
  ports.bridge.open = async () => {
    throw new Error("PortForwardError: refused");
  };
  const { connect } = windowOf({
    machines: { [id]: remoteMachine },
    files: { [id]: agent.bridge },
    ports,
    storage,
  });
  await assert.rejects(connect(`${id}:t`), { code: "OFFLINE" });
  assert.deepEqual(JSON.parse(storage.getItem("t3-tools:forwards:v1") ?? "[]"), []);
});

test("After the companion restarts, the next request finds it again and the old forward closes", async (t) => {
  const agent = await companion(t);
  const ports = createPorts(t);
  const id = env();
  const { connect, reads } = windowOf({
    machines: { [id]: remoteMachine },
    files: { [id]: agent.bridge },
    ports,
  });
  const relay = await connect(`${id}:thread`);
  const before = agent.address;
  const key = await threadHash(`${id}:thread`);
  await relay.request("bind", { key, binding: BINDING });

  await agent.stop();
  await agent.start();
  assert.notEqual(agent.address.token, before.token);
  // The request that meets the old address fails and is not sent again.
  await assert.rejects(relay.request("bind", { key, binding: null }), { code: "OFFLINE" });
  assert.deepEqual(await relay.request("lookup", { keys: [key] }), {
    bindings: { [key]: BINDING },
  });
  assert.equal(reads.length, 2);
  await t.waitFor(() => assert.equal(ports.has(id, before.port), false));
  assert.ok(ports.has(id, agent.address.port));
  relay.release();
});

test("A request is sent once, and a failure never repeats it or reveals the address", async (t) => {
  const agent = await companion(t);
  const ports = createPorts(t);
  const id = env();
  const sent = [];
  let failNext = false;
  const { connect } = windowOf({
    machines: { [id]: remoteMachine },
    files: { [id]: agent.bridge },
    ports,
    async fetcher(url, init) {
      sent.push(String(url).split("/").pop());
      const response = await fetch(url, init);
      if (failNext) {
        failNext = false;
        throw new TypeError("socket hang up");
      }
      return response;
    },
  });
  const relay = await connect(`${id}:thread`);
  sent.length = 0;
  failNext = true;
  await assert.rejects(
    relay.request("bind", { key: await threadHash(`${id}:t`), binding: BINDING }),
    { code: "OFFLINE" },
  );
  assert.deepEqual(sent, ["bind"]);

  const refused = await relay.request("bind", { key: "nope", binding: BINDING }).catch((e) => e);
  assert.equal(refused.status, 400);
  assert.ok(!refused.message.includes(agent.address.token));
  await assert.rejects(relay.request("../projects", {}), { code: "INVALID_REQUEST" });
  relay.release();
});

test("A stale record never stops a forward that the user made later on the same port", async (t) => {
  const agent = await companion(t);
  const ports = createPorts(t);
  const id = env();
  const storage = memoryStorage();
  const options = {
    machines: { [id]: remoteMachine },
    files: { [id]: agent.bridge },
    ports,
    storage,
  };
  const relay = await windowOf(options).connect(`${id}:thread`);
  relay.release();
  await t.waitFor(() => assert.equal(ports.has(id, agent.address.port), false));

  // An earlier window opened a forward to an old companion port and quit without stopping it.
  storage.setItem("t3-tools:forwards:v1", JSON.stringify([`${id}:1`]));
  const again = await windowOf(options).connect(`${id}:thread`);
  await settle();
  // Port 1 is gone, so its record goes too. A user forward there later stays.
  assert.deepEqual(JSON.parse(storage.getItem("t3-tools:forwards:v1")), [
    `${id}:${agent.address.port}`,
  ]);
  again.release();
});

test("A forward left by an earlier window to an old companion port is stopped", async (t) => {
  const agent = await companion(t);
  const old = await companion(t);
  const ports = createPorts(t);
  const id = env();
  const storage = memoryStorage();
  await ports.bridge.open(id, old.address.port);
  storage.setItem("t3-tools:forwards:v1", JSON.stringify([`${id}:${old.address.port}`]));
  const relay = await windowOf({
    machines: { [id]: remoteMachine },
    files: { [id]: agent.bridge },
    ports,
    storage,
  }).connect(`${id}:thread`);
  await t.waitFor(() => assert.equal(ports.has(id, old.address.port), false));
  relay.release();
});

test("A release while connecting still closes the forward", async (t) => {
  const agent = await companion(t);
  const ports = createPorts(t);
  const id = env();
  const { connect } = windowOf({
    machines: { [id]: remoteMachine },
    files: { [id]: agent.bridge },
    ports,
  });
  const relay = await connect(`${id}:a`);
  const pending = connect(`${id}:b`);
  relay.release();
  (await pending).release();
  await t.waitFor(() => assert.equal(ports.has(id, agent.address.port), false));
});

test("A companion refusal keeps its code and status", async (t) => {
  const storeDir = await mkdtemp(join(tmpdir(), "t3-tool-relay-"));
  const service = createRelay({
    storeDir,
    read: readBody,
    approval() {
      throw new HostError(409, "Approve Studio first.", "MCP_NOT_APPROVED");
    },
  });
  t.after(async () => {
    await service.close();
    await rm(storeDir, { recursive: true, force: true });
  });
  await service.start();
  const ports = createPorts(t);
  const id = env();
  const { connect } = windowOf({
    machines: { [id]: { label: "Here", own: true, keybindingsConfigPath: "" } },
    local: () => service.capability(),
    ports,
  });
  const relay = await connect(`${id}:t`);
  const hex = (n) => "a".repeat(n);
  const error = await relay
    .request("register", { key: hex(64), scene: hex(32), owner: hex(64) })
    .catch((e) => e);
  assert.equal(error.code, "MCP_NOT_APPROVED");
  assert.equal(error.status, 409);
  relay.release();
});
