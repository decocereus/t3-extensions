// Tool threads kept in step between devices through a real companion on the thread's machine. Each
// device has its own storage, and the companion has a temporary store.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRelay } from "./relay.mjs";
import { readBody } from "./server.mjs";
import { createRelayPool, threadHash } from "./web/toolRelayPool.ts";
import { createToolSync } from "./web/toolSync.ts";
import { createToolThreads, readBinding } from "./web/toolThreads.ts";

const CLIPS = { libraryId: "library-1", projectId: "default", viewId: "clips.main" };
const STUDIO = { libraryId: "library-2", projectId: "promo", viewId: "studio.main" };
const UPDATED = "2026-01-01T00:00:00.000Z";
let unique = 0;

async function companion(t) {
  const storeDir = await mkdtemp(join(tmpdir(), "t3-tool-sync-"));
  const service = createRelay({ storeDir, read: readBody, approval: () => ({ digest: "d" }) });
  t.after(async () => {
    await service.close();
    await rm(storeDir, { recursive: true, force: true });
  });
  await service.start();
  const saved = async () => {
    try {
      return JSON.parse(await readFile(join(storeDir, "thread-tools.json"), "utf8")).bindings;
    } catch {
      return {};
    }
  };
  return { address: () => service.capability(), saved };
}

function memoryStorage(entries = {}) {
  const values = new Map(Object.entries(entries));
  return {
    getItem: (k) => values.get(k) ?? null,
    setItem: (k, v) => void values.set(k, v),
    values,
  };
}

/**
 * One device of the user. `wrap(action, body, send)` can refuse a request or change what the
 * companion answers, to stand in for another window or device acting in the middle of a pass.
 */
function device(t, machine, { storage = memoryStorage(), wrap, visible = () => true } = {}) {
  let clock = Date.parse(UPDATED);
  const store = createToolThreads(
    () => storage,
    () => new Date(clock).toISOString(),
  );
  const pool = createRelayPool({
    machine: () => ({ label: "Agent box", own: true, keybindingsConfigPath: "" }),
    readFile: async () => assert.fail("a local companion needs no file read"),
    localRelay: async () => machine.address(),
    ports: {
      list: async () => [],
      open: assert.fail,
      stop: assert.fail,
      isSameMachine: () => false,
    },
    storage: () => memoryStorage(),
    locks: navigator.locks,
    explain: (problem) => problem,
    fetch,
    lingerMs: 0,
  });
  const counts = { connects: 0, releases: 0, requests: [] };
  let failure;
  const sync = createToolSync({
    store,
    async connect(key) {
      counts.connects++;
      if (failure) throw failure;
      const relay = await pool(key);
      return {
        ...relay,
        async request(action, body, signal) {
          counts.requests.push(action);
          const send = () => relay.request(action, body, signal);
          return wrap ? wrap(action, body, send) : send();
        },
        release() {
          counts.releases++;
          relay.release();
        },
      };
    },
    hash: threadHash,
    readBinding,
    exclusive: (name, task) => navigator.locks.request(name, task),
    visible,
    now: () => clock,
  });
  t.after(() => sync.watch([]));
  return {
    store,
    storage,
    sync,
    counts,
    fail: (error) => (failure = error),
    /** Moves this device's clock, which only decides when the next pass may run. */
    later: (ms) => (clock += ms),
    /** Lists threads the way T3 does, then asks for a pass now. */
    list(environmentId, ids) {
      sync.watch([
        {
          environmentId,
          threads: ids.map((id) => ({ key: `${environmentId}:${id}`, updatedAt: UPDATED })),
        },
      ]);
      sync.wake();
    },
  };
}

const env = () => `env-${++unique}`;
// Passes run on the sync's own timers, which wait up to 1.5 seconds for T3 to list new threads.
const until = (t, check) => t.waitFor(check, { timeout: 5_000, interval: 10 });
const passes = (counts, n) => counts.releases >= n && counts.connects === counts.releases;

test("A tool saved before devices shared them reaches the thread's machine", async (t) => {
  const machine = await companion(t);
  const id = env();
  // What an older version saved: bindings and layouts, and no sync notes.
  const storage = memoryStorage({
    "t3-tools:threads:v1": JSON.stringify({
      [`${id}:old`]: { binding: CLIPS, layout: "split", updatedAt: UPDATED },
    }),
  });
  const here = device(t, machine, { storage });
  here.list(id, ["old", "ordinary"]);
  const key = await threadHash(`${id}:old`);
  await until(t, async () => assert.deepEqual(await machine.saved(), { [key]: CLIPS }));
  assert.equal(here.store.get(`${id}:old`).layout, "split");
  assert.equal(here.store.get(`${id}:ordinary`), undefined);
  await until(t, () => assert.ok(passes(here.counts, 1)));
});

test("Another device finds the tool with its chat in front, and ordinary chats stay untouched", async (t) => {
  const machine = await companion(t);
  const id = env();
  const first = device(t, machine);
  first.store.bind(`${id}:tool`, STUDIO);
  first.list(id, ["tool", "chat"]);
  await until(t, async () => assert.equal(Object.keys(await machine.saved()).length, 1));

  const second = device(t, machine);
  second.list(id, ["tool", "chat"]);
  await until(t, () => assert.deepEqual(second.store.get(`${id}:tool`)?.binding, STUDIO));
  assert.equal(second.store.get(`${id}:tool`).layout, "chat");
  assert.equal(second.store.get(`${id}:chat`), undefined);
  await until(t, () => assert.ok(passes(second.counts, 1)));
  // Nothing was written for the ordinary chat, on the machine or on the device.
  assert.ok(!second.counts.requests.includes("bind"));
  assert.ok(![...second.storage.values.values()].some((value) => value.includes(`${id}:chat`)));
});

test("Removing the tool on one device removes it everywhere, and the chat stays", async (t) => {
  const machine = await companion(t);
  const id = env();
  const first = device(t, machine);
  const second = device(t, machine);
  first.store.bind(`${id}:tool`, CLIPS);
  first.list(id, ["tool"]);
  await until(t, async () => assert.equal(Object.keys(await machine.saved()).length, 1));
  second.list(id, ["tool"]);
  await until(t, () => assert.ok(second.store.get(`${id}:tool`)));

  first.store.remove(`${id}:tool`);
  // The local change goes out on its own, without waiting for the next refresh.
  await until(t, async () => assert.deepEqual(await machine.saved(), {}));
  second.later(300_000);
  second.sync.wake();
  await until(t, () => assert.equal(second.store.get(`${id}:tool`), undefined));
  assert.equal(second.storage.getItem("t3-tools:sync:v1"), "{}");
});

test("A choice made here wins over an older one on the machine", async (t) => {
  const machine = await companion(t);
  const id = env();
  const other = device(t, machine);
  other.store.bind(`${id}:t`, CLIPS);
  other.list(id, ["t"]);
  await until(t, async () => assert.equal(Object.keys(await machine.saved()).length, 1));

  const here = device(t, machine);
  here.store.bind(`${id}:t`, STUDIO);
  here.list(id, ["t"]);
  const key = await threadHash(`${id}:t`);
  await until(t, async () => assert.deepEqual(await machine.saved(), { [key]: STUDIO }));
  assert.deepEqual(here.store.get(`${id}:t`).binding, STUDIO);
});

test("A change made in another window during a pass is not undone by that pass", async (t) => {
  const machine = await companion(t);
  const id = env();
  const storage = memoryStorage();
  const window = createToolThreads(() => storage);
  const key = await threadHash(`${id}:t`);
  let raced = false;
  const here = device(t, machine, {
    storage,
    async wrap(action, _body, send) {
      const reply = await send();
      // The lookup still shows the tool, but the user removes it before the reply is used.
      if (action === "lookup" && reply.bindings[key] && !raced) {
        raced = true;
        window.remove(`${id}:t`);
        // The browser tells this window a moment later.
        setTimeout(() => here.store.refresh("t3-tools:threads:v1"));
      }
      return reply;
    },
  });
  here.store.bind(`${id}:t`, CLIPS);
  here.list(id, ["t"]);
  await until(t, () => assert.ok(raced));
  await until(t, async () => assert.deepEqual(await machine.saved(), {}));
  assert.equal(here.store.get(`${id}:t`), undefined);
  assert.deepEqual(here.store.sync.owed(id), []);
});

test("A tool chosen for a thread that T3 has not listed yet waits for it", async (t) => {
  const machine = await companion(t);
  const id = env();
  const here = device(t, machine);
  here.store.bind(`${id}:new`, CLIPS);
  here.list(id, ["other"]);
  await until(t, () => assert.ok(passes(here.counts, 1)));
  assert.deepEqual(await machine.saved(), {});
  here.list(id, ["other", "new"]);
  await until(t, async () => assert.equal(Object.keys(await machine.saved()).length, 1));
});

test("An entry from a newer version is not taken as a removal", async (t) => {
  const machine = await companion(t);
  const id = env();
  const key = await threadHash(`${id}:t`);
  const here = device(t, machine, {
    async wrap(action, _body, send) {
      const reply = await send();
      return action === "lookup" && reply.bindings[key]
        ? { bindings: { ...reply.bindings, [key]: { tool: "from the future" } } }
        : reply;
    },
  });
  here.store.bind(`${id}:t`, CLIPS);
  here.list(id, ["t"]);
  await until(t, async () => assert.equal(Object.keys(await machine.saved()).length, 1));
  here.later(300_000);
  here.sync.wake();
  await until(t, () => assert.ok(passes(here.counts, 2)));
  assert.deepEqual(here.store.get(`${id}:t`).binding, CLIPS);
});

test("A thread the machine refuses does not hold back the others", async (t) => {
  const machine = await companion(t);
  const id = env();
  const refusedKey = await threadHash(`${id}:a`);
  const here = device(t, machine, {
    async wrap(action, body, send) {
      if (action === "bind" && body.key === refusedKey)
        throw Object.assign(new Error("Remove a tool from another thread first."), {
          code: "TOO_MANY_BINDINGS",
          status: 409,
        });
      return send();
    },
  });
  here.store.bind(`${id}:a`, CLIPS);
  here.store.bind(`${id}:b`, STUDIO);
  here.list(id, ["a", "b"]);
  await until(t, async () =>
    assert.deepEqual(await machine.saved(), { [await threadHash(`${id}:b`)]: STUDIO }),
  );
  // The refused choice stays owed for a later pass.
  assert.deepEqual(here.store.sync.owed(id), [{ key: `${id}:a`, binding: CLIPS }]);
});

test("Without a companion the device keeps its tools and waits instead of asking again", async (t) => {
  const machine = await companion(t);
  const id = env();
  const here = device(t, machine);
  here.fail(Object.assign(new Error("Start the companion."), { code: "NOT_RUNNING" }));
  here.store.bind(`${id}:t`, CLIPS);
  here.list(id, ["t"]);
  await until(t, () => assert.equal(here.counts.connects, 1));
  // A return to the window soon after does not ask again.
  here.later(60_000);
  here.sync.wake();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(here.counts.connects, 1);
  assert.deepEqual(here.store.get(`${id}:t`).binding, CLIPS);
  assert.deepEqual(await machine.saved(), {});
});

test("Every pass releases its connection, and a machine that goes away is not asked again", async (t) => {
  const machine = await companion(t);
  const id = env();
  const here = device(t, machine);
  here.store.bind(`${id}:t`, CLIPS);
  here.list(id, ["t"]);
  await until(t, () => assert.ok(passes(here.counts, 1)));
  here.sync.watch([]);
  here.later(300_000);
  here.sync.wake();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(here.counts.connects, here.counts.releases);
  assert.equal(here.counts.connects, 1);
});

test("A hidden window sends only its own changes", async (t) => {
  const machine = await companion(t);
  const id = env();
  let shown = true;
  const here = device(t, machine, { visible: () => shown });
  here.list(id, ["t"]);
  await until(t, () => assert.ok(passes(here.counts, 1)));
  shown = false;
  here.later(300_000);
  here.sync.wake();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(here.counts.connects, 1);

  here.store.bind(`${id}:t`, CLIPS);
  await until(t, async () => assert.equal(Object.keys(await machine.saved()).length, 1));
});

test("Many threads are compared in batches the companion accepts", async (t) => {
  const machine = await companion(t);
  const id = env();
  const ids = Array.from({ length: 230 }, (_, index) => `t${index}`);
  const other = device(t, machine);
  other.store.bind(`${id}:t229`, STUDIO);
  other.list(id, ["t229"]);
  await until(t, async () => assert.equal(Object.keys(await machine.saved()).length, 1));

  const here = device(t, machine);
  here.list(id, ids);
  await until(t, () => assert.deepEqual(here.store.get(`${id}:t229`)?.binding, STUDIO));
  assert.equal(here.counts.requests.filter((action) => action === "lookup").length, 3);
});
