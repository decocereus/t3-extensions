import test from "node:test";
import assert from "node:assert/strict";

const { createBoundThread, createToolThreads, recentTools, MAX_RECENT_TOOLS } =
  await import("./web/toolThreads.ts");

const CLIPS = { libraryId: "library-1", projectId: "default", viewId: "clips.main" };
const STUDIO = { libraryId: "library-1", projectId: "promo", viewId: "studio.main" };
const KEY = "t3-tools:threads:v1";

/** One device's localStorage, which every window of the app shares. */
function device(saved) {
  const values = new Map(saved === undefined ? [] : [[KEY, saved]]);
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    saved: () => values.get(KEY),
  };
}
let minute = 0;
const now = () => new Date(Date.UTC(2026, 0, 1, 0, minute++)).toISOString();
const open = (storage) => createToolThreads(() => storage, now);

test("A thread opens its own tool again after a restart, and other threads stay ordinary", () => {
  const storage = device();
  open(storage).bind("env-a:thread-1", CLIPS);

  const restarted = open(storage);
  assert.deepEqual(restarted.get("env-a:thread-1").binding, CLIPS);
  assert.equal(restarted.get("env-a:thread-1").layout, "tool");
  assert.equal(restarted.get("env-a:thread-2"), undefined);
  // The same thread id on another machine is another thread.
  assert.equal(restarted.get("env-b:thread-1"), undefined);
  assert.equal(restarted.get(null), undefined);
  assert.equal(restarted.get("constructor"), undefined);
});

test("Closing the tool keeps the binding, so the thread can open it again", () => {
  const storage = device();
  const threads = open(storage);
  threads.bind("env:t", CLIPS);
  threads.setLayout("env:t", "split");
  threads.setLayout("env:t", "chat");
  assert.deepEqual(open(storage).get("env:t").binding, CLIPS);
  assert.equal(open(storage).get("env:t").layout, "chat");
  threads.setLayout("env:t", "tool");
  assert.equal(open(storage).get("env:t").layout, "tool");
});

test("Only bind() turns a thread into a tool thread", () => {
  const threads = open(device());
  threads.setLayout("env:ordinary", "tool");
  threads.update("env:ordinary", CLIPS);
  assert.equal(threads.get("env:ordinary"), undefined);
});

test("Switching the view changes one thread and keeps its layout", () => {
  const threads = open(device());
  threads.bind("env:a", CLIPS);
  threads.bind("env:b", CLIPS);
  threads.setLayout("env:a", "split");
  threads.update("env:a", STUDIO);
  assert.deepEqual(threads.get("env:a").binding, STUDIO);
  assert.equal(threads.get("env:a").layout, "split");
  assert.deepEqual(threads.get("env:b").binding, CLIPS);
});

test("Only ids and times are saved", () => {
  const storage = device();
  const threads = open(storage);
  threads.bind("env:t", { ...CLIPS, path: "/Users/me/Movies", token: "secret" });
  assert.deepEqual(Object.keys(JSON.parse(storage.saved())["env:t"]).sort(), [
    "binding",
    "layout",
    "updatedAt",
  ]);
  assert.deepEqual(JSON.parse(storage.saved())["env:t"].binding, CLIPS);
  for (const projectId of ["/Users/me/Movies", "..\\x", "http://host/secret", "", undefined])
    assert.throws(() => threads.bind("env:u", { ...CLIPS, projectId }), /cannot be linked/);
  assert.throws(() => threads.bind("no-environment", CLIPS), /cannot be linked/);
  threads.update("env:t", { ...CLIPS, projectId: "/Users/me/Movies" });
  assert.deepEqual(threads.get("env:t").binding, CLIPS);
});

test("Damaged records are ignored without losing the good ones", () => {
  const good = { binding: CLIPS, layout: "tool", updatedAt: "2026-01-01T00:00:00.000Z" };
  const threads = open(
    device(
      JSON.stringify({
        "env:good": good,
        "env:later-layout": { ...good, layout: "theater" },
        "env:no-view": { ...good, binding: { ...CLIPS, viewId: 3 } },
        "env:no-time": { ...good, updatedAt: "soon" },
        "env:null": null,
        "/a/path": good,
      }),
    ),
  );
  assert.deepEqual(Object.keys(threads.all()), ["env:good", "env:later-layout"]);
  assert.equal(threads.get("env:later-layout").layout, "tool");
  for (const saved of ["{", "[]", "null", "7"]) assert.deepEqual(open(device(saved)).all(), {});
});

test("Windows see each other's bindings and never overwrite them", () => {
  const storage = device();
  const [first, second] = [open(storage), open(storage)];
  first.all();
  second.all();
  let heard = 0;
  const stop = second.subscribe(() => heard++);

  first.bind("env:a", CLIPS);
  second.refresh("another-key");
  assert.equal(heard, 0);
  second.refresh(KEY);
  assert.equal(heard, 1);
  assert.deepEqual(second.get("env:a").binding, CLIPS);

  // A write that lands before the storage event still keeps the other window's thread.
  first.bind("env:b", CLIPS);
  second.bind("env:c", STUDIO);
  assert.deepEqual(Object.keys(open(storage).all()).sort(), ["env:a", "env:b", "env:c"]);

  stop();
  second.setLayout("env:c", "chat");
  assert.equal(heard, 2);
});

test("A binding lasts for the session when storage is full or blocked", () => {
  const threads = createToolThreads(() => {
    throw new Error("blocked");
  }, now);
  threads.bind("env:a", CLIPS);
  threads.bind("env:b", STUDIO);
  assert.deepEqual(threads.get("env:a").binding, CLIPS);
  assert.deepEqual(threads.get("env:b").binding, STUDIO);

  const full = device();
  full.setItem = () => {
    throw new Error("quota");
  };
  const kept = open(full);
  kept.bind("env:a", CLIPS);
  kept.setLayout("env:a", "split");
  assert.equal(kept.get("env:a").layout, "split");
});

test("Unrelated changes keep a thread's record, so its row and frame do not render again", () => {
  const threads = open(device());
  threads.bind("env:a", CLIPS);
  const before = threads.get("env:a");
  threads.bind("env:b", STUDIO);
  assert.equal(threads.get("env:a"), before);
});

test("Every binding is kept, and only the Recent list is limited", () => {
  const storage = device();
  const threads = open(storage);
  const keys = Array.from({ length: 620 }, (_, index) => `env:t${index}`);
  for (const key of keys) threads.bind(key, CLIPS);
  const restarted = open(storage);
  assert.equal(Object.keys(restarted.all()).length, 620);
  assert.deepEqual(restarted.get("env:t0").binding, CLIPS);
  const recent = recentTools(
    restarted.all(),
    keys.map((key) => ({ key, title: key })),
  );
  assert.equal(recent.length, MAX_RECENT_TOOLS);
  assert.equal(recent[0].key, "env:t619");
});

test("Recent lists tool threads that T3 still has, with T3's titles", () => {
  const threads = open(device());
  threads.bind("env:old", CLIPS);
  threads.bind("env:deleted", CLIPS);
  threads.bind("env:new", STUDIO);
  const recent = recentTools(threads.all(), [
    { key: "env:old", title: "Renamed in T3" },
    { key: "env:chat", title: "Open Clips" },
    { key: "env:new", title: "Promo" },
  ]);
  assert.deepEqual(
    recent.map(({ key, title, viewId, projectId }) => ({ key, title, viewId, projectId })),
    [
      { key: "env:new", title: "Promo", viewId: "studio.main", projectId: "promo" },
      { key: "env:old", title: "Renamed in T3", viewId: "clips.main", projectId: "default" },
    ],
  );
});

/** Creates `env:new` against a fake T3 that may lose its reply or list the thread late. */
function creation({ binding = CLIPS, reply, listed }) {
  const storage = device();
  const threads = open(storage);
  const shells = [{ key: "env:chat", title: "Ordinary chat" }];
  const calls = { dispatch: 0, boundFirst: false };
  const done = createBoundThread({
    bind: () => threads.bind("env:new", binding),
    dispatch: async () => {
      calls.dispatch++;
      calls.boundFirst = open(storage).get("env:new") !== undefined;
      if (reply) throw reply;
    },
    waitForShell: async () => {
      if (listed) shells.push({ key: "env:new", title: "New" });
      return listed;
    },
  });
  const recent = () => recentTools(open(storage).all(), shells).map(({ key }) => key);
  return { calls, done, recent, shells, storage };
}

test("A new thread is bound before T3 is asked to create it", async () => {
  const { calls, done, recent } = creation({ listed: true });
  await done;
  assert.deepEqual(calls, { dispatch: 1, boundFirst: true });
  assert.deepEqual(recent(), ["env:new"]);
});

test("A lost reply still opens the thread that T3 created", async () => {
  const { calls, done, recent, storage } = creation({ reply: new Error("dropped"), listed: true });
  await done;
  assert.equal(calls.dispatch, 1);
  assert.deepEqual(recent(), ["env:new"]);
  assert.deepEqual(open(storage).get("env:new").binding, CLIPS);
  assert.equal(open(storage).get("env:chat"), undefined);
});

test("A failed creation reports its error once and lists nothing unless T3 adds it later", async () => {
  const reply = new Error("refused");
  const { calls, done, recent, shells } = creation({ reply, listed: false });
  await assert.rejects(done, (error) => error === reply);
  assert.equal(calls.dispatch, 1);
  assert.deepEqual(recent(), []);
  shells.push({ key: "env:new", title: "Arrived late" });
  assert.deepEqual(recent(), ["env:new"]);
});

test("An invalid tool never reaches T3", async () => {
  const { calls, done } = creation({ binding: { ...CLIPS, projectId: "/Users/me" }, listed: true });
  await assert.rejects(done, /cannot be linked/);
  assert.equal(calls.dispatch, 0);
});

const SYNC = "t3-tools:sync:v1";

/** A device whose storage also keeps the sync notes. */
function synced() {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    notes: () => JSON.parse(values.get(SYNC) ?? "{}"),
    writes: 0,
  };
  const setItem = storage.setItem;
  storage.setItem = (key, value) => {
    storage.writes++;
    setItem(key, value);
  };
  return { storage, threads: open(storage) };
}

test("Ordinary chats are never written, whatever their machine says", () => {
  const { storage, threads } = synced();
  threads.remove("env:chat");
  threads.setLayout("env:chat", "tool");
  assert.equal(threads.sync.merge("env:chat", null), undefined);
  assert.equal(storage.writes, 0);
  assert.deepEqual(threads.sync.owed("env"), []);
});

test("A choice made here is owed to the thread's machine until it accepts that same choice", () => {
  const { storage, threads } = synced();
  threads.bind("env:t", CLIPS);
  threads.bind("other:t", STUDIO);
  assert.deepEqual(threads.sync.owed("env"), [{ key: "env:t", binding: CLIPS }]);

  // The user picks another view while the first one is on its way.
  threads.update("env:t", STUDIO);
  threads.sync.settle("env:t", CLIPS);
  assert.deepEqual(threads.sync.owed("env"), [{ key: "env:t", binding: STUDIO }]);
  threads.sync.settle("env:t", STUDIO);
  assert.deepEqual(threads.sync.owed("env"), []);
  assert.deepEqual(storage.notes()["env:t"], { base: STUDIO });

  // Layouts stay on this device.
  threads.setLayout("env:t", "split");
  assert.deepEqual(threads.sync.owed("env"), []);
});

test("Removing the tool is owed as a removal, and the machine's old answer never restores it", () => {
  const { storage, threads } = synced();
  threads.bind("env:t", CLIPS);
  threads.sync.settle("env:t", CLIPS);
  threads.remove("env:t");
  assert.deepEqual(threads.sync.owed("env"), [{ key: "env:t", binding: null }]);
  assert.equal(threads.sync.merge("env:t", CLIPS), undefined);
  assert.equal(threads.get("env:t"), undefined);
  threads.sync.settle("env:t", null);
  assert.deepEqual(storage.notes(), {});
  assert.deepEqual(threads.sync.owed("env"), []);
});

test("Another device's change replaces the binding here and keeps this device's layout", () => {
  const { threads } = synced();
  threads.bind("env:t", CLIPS);
  threads.setLayout("env:t", "split");
  threads.sync.settle("env:t", CLIPS);
  assert.equal(threads.sync.merge("env:t", STUDIO), undefined);
  assert.deepEqual(threads.get("env:t").binding, STUDIO);
  assert.equal(threads.get("env:t").layout, "split");
  // Another device removed it.
  assert.equal(threads.sync.merge("env:t", null), undefined);
  assert.equal(threads.get("env:t"), undefined);
});

test("Before the first comparison a tool made here is kept and offered to the machine", () => {
  const storage = device(
    JSON.stringify({
      "env:old": { binding: CLIPS, layout: "tool", updatedAt: "2026-01-01T00:00:00.000Z" },
      "env:mine": { binding: CLIPS, layout: "split", updatedAt: "2026-01-01T00:00:00.000Z" },
    }),
  );
  const threads = open(storage);
  // The machine has nothing yet, so this device's tool goes there.
  assert.deepEqual(threads.sync.merge("env:old", null), CLIPS);
  // The machine has another library's tool, which this device's own choice is not mixed up with.
  assert.equal(threads.sync.merge("env:mine", STUDIO), undefined);
  assert.deepEqual(threads.get("env:mine").binding, CLIPS);
  assert.equal(threads.get("env:mine").layout, "split");
});

test("A tool found on another device opens with its chat in front", () => {
  const { threads } = synced();
  assert.equal(threads.sync.merge("env:t", STUDIO, "2025-06-01T00:00:00.000Z"), undefined);
  assert.deepEqual(threads.get("env:t"), {
    binding: STUDIO,
    layout: "chat",
    updatedAt: "2025-06-01T00:00:00.000Z",
  });
  assert.equal(threads.sync.merge("not a key", STUDIO), undefined);
  assert.equal(threads.get("not a key"), undefined);
});

test("A window that reads another window's change first still tells its listeners", () => {
  const storage = device();
  const [first, second] = [open(storage), open(storage)];
  second.all();
  let heard = 0;
  second.subscribe(() => heard++);
  first.bind("env:a", CLIPS);
  // The sync reads storage before the browser's storage event arrives.
  second.sync.owed("env");
  assert.equal(heard, 1);
  second.refresh(KEY);
  assert.equal(heard, 1);
});
