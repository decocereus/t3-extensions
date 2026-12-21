import test from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { extension, temporary, writeFiles } from "./fixtures.mjs";
import { packExtension, signExtension } from "./package.mjs";
import { readManifest } from "./registry.mjs";
import { createStore } from "./store.mjs";

const keys = generateKeyPairSync("ed25519");
function setup(t, { seeds = [], builtins = [] } = {}) {
  const dir = temporary(t);
  const root = join(dir, "repo");
  const storeDir = join(dir, "store");
  mkdirSync(join(root, "plugins"), { recursive: true });
  for (const id of builtins) extension(join(root, "plugins", id), id);
  writeFileSync(join(root, "plugins.json"), JSON.stringify(seeds));
  const open = (options) => createStore({ root, storeDir, key: keys.publicKey, ...options });
  return { dir, root, storeDir, open };
}
async function pack(dir, name, id, changes, files) {
  const source = extension(join(dir, name), id, changes, files);
  const path = join(dir, name + ".t3ext");
  const archive = await packExtension(source);
  writeFileSync(path, archive);
  return { source, path, archive, manifest: readManifest(source) };
}

test("plugins.json seeds the first run only, and an empty set is valid", (t) => {
  const f = setup(t, { seeds: ["notes"], builtins: ["notes", "review"] });
  const store = f.open();
  assert.deepEqual(
    store.list().map((item) => [item.id, item.enabled, item.nativeApproved, item.mcpApproved]),
    [
      ["notes", true, true, false],
      ["review", false, false, false],
    ],
  );
  assert.equal(store.revision(), 1);
  writeFileSync(join(f.root, "plugins.json"), JSON.stringify(["review"]));
  assert.deepEqual(
    f
      .open()
      .list()
      .map((item) => item.enabled),
    [true, false],
  );
  const empty = setup(t);
  assert.deepEqual(empty.open().list(), []);
  assert.throws(() => setup(t, { seeds: ["missing"] }).open(), /missing/);
  assert.deepEqual(
    setup(t, { builtins: ["notes"] })
      .open({ enabled: ["notes"] })
      .get("notes").enabled,
    true,
  );
});

test("A read-only store writes nothing", (t) => {
  const f = setup(t, { seeds: ["notes"], builtins: ["notes"] });
  const store = f.open({ readOnly: true });
  assert.equal(store.get("notes").enabled, true);
  assert.equal(existsSync(f.storeDir), false);
});

test("Native approval covers exact files, and shipped tools stay trusted across updates", (t) => {
  const f = setup(t, { seeds: ["custom", "notes"], builtins: ["custom", "notes"] });
  const before = f.open().list();
  for (const id of ["custom", "notes"])
    appendFileSync(join(f.root, "plugins", id, "server/index.mjs"), "\n// changed");
  const [custom, notes] = f.open().list();
  assert.notEqual(custom.digest, before[0].digest);
  assert.deepEqual(
    [custom.enabled, custom.nativeApproved, custom.status],
    [false, false, "failed"],
  );
  assert.match(custom.error, /changed/);
  assert.deepEqual([notes.enabled, notes.nativeApproved], [true, true]);
});

test("A bundled view appears after its web entry is built", (t) => {
  const f = setup(t, { seeds: ["notes"], builtins: ["notes"] });
  const entry = join(f.root, "plugins/notes/web/dist/index.html");
  rmSync(entry);
  const store = f.open();
  assert.deepEqual(store.get("notes").contributes.views, []);
  assert.match(store.get("notes").error, /extensions:build/);
  assert.equal(store.resolve("notes").enabled, true);
  writeFileSync(entry, "<!doctype html>");
  assert.equal(store.get("notes").contributes.views.length, 1);
});

test("API 1 keeps its server, and only a built entry becomes a view", (t) => {
  const f = setup(t);
  const dir = writeFiles(join(f.root, "plugins/old"), {
    "plugin.json": { api: 1, id: "old", name: "Old", version: "0.1.0" },
    "web/index.tsx": "x",
    "server/index.mjs": "throw Error('not evaluated')",
  });
  const item = f.open().get("old");
  assert.deepEqual([item.trust, item.enabled, item.contributes.views], ["native", false, []]);
  writeFiles(dir, { "web/dist/index.html": "<!doctype html>" });
  assert.deepEqual(f.open().get("old").contributes.views, [
    { id: "old.main", title: "Old", order: 100 },
  ]);
});

test("Installing stores immutable, disabled versions without running them", async (t) => {
  const f = setup(t);
  const store = f.open();
  const one = await pack(f.dir, "one", "notes", { aliases: ["acme.notes"] });
  const item = await store.install({ source: "package", path: one.path });
  assert.deepEqual(
    [item.source, item.provenance, item.enabled, item.nativeApproved, item.status],
    ["installed", "unsigned", false, false, "disabled"],
  );
  const { revision } = JSON.parse(readFileSync(join(f.storeDir, "state.json"), "utf8"));
  assert.equal(revision, 2);
  const again = await store.install({ source: "package", path: one.path });
  const directory = await store.install({ source: "directory", path: one.source });
  assert.deepEqual([again.digest, directory.digest], [item.digest, item.digest]);
  assert.equal(store.revision(), 2);

  assert.equal(store.get("acme.notes").id, "notes");
  const resolved = store.resolve("acme.notes");
  assert.equal(resolved.dir, join(f.storeDir, "installed/notes/1.0.0"));
  assert.deepEqual(
    [resolved.digest, resolved.enabled, resolved.mcpApproved, resolved.main],
    [item.digest, false, false, "server/index.mjs"],
  );
  assert.throws(() => store.resolve("missing"), { status: 404 });
  assert.equal(store.get("missing"), null);

  const changed = await pack(f.dir, "changed", "notes", { aliases: ["acme.notes"], name: "Other" });
  await assert.rejects(store.install({ source: "package", path: changed.path }), {
    code: "VERSION_CONFLICT",
    status: 409,
  });
  const clash = await pack(f.dir, "clash", "review", { aliases: ["acme.notes"] });
  await assert.rejects(store.install({ source: "package", path: clash.path }), {
    code: "EXTENSION_CONFLICT",
  });
  const future = await pack(f.dir, "future", "later", { engines: { t3Host: "^2.9.0" } });
  await assert.rejects(store.install({ source: "package", path: future.path }), { status: 426 });
  await assert.rejects(store.install({ source: "package", path: "notes.t3ext" }), /absolute/);
  assert.deepEqual(
    store.list().map((entry) => entry.name),
    ["notes"],
  );
  assert.deepEqual(readdirSync(join(f.storeDir, "staging")), []);
  assert.equal(existsSync(join(f.storeDir, "lock")), false);
});

test("A signature must match, and tampered files stop an installed version", async (t) => {
  const f = setup(t);
  const store = f.open();
  const one = await pack(f.dir, "one", "notes");
  const signature = one.path + ".sig.json";
  writeFileSync(
    signature,
    JSON.stringify(
      signExtension(one.archive, one.manifest, generateKeyPairSync("ed25519").privateKey),
    ),
  );
  const install = () => store.install({ source: "package", path: one.path });
  await assert.rejects(install(), { code: "INVALID_SIGNATURE" });
  const envelope = signExtension(one.archive, one.manifest, keys.privateKey);
  writeFileSync(signature, JSON.stringify(envelope));
  writeFileSync(one.path, Buffer.concat([one.archive, Buffer.from("x")]));
  await assert.rejects(install(), { code: "INVALID_SIGNATURE" });
  assert.deepEqual(store.list(), []);
  writeFileSync(one.path, one.archive);
  const item = await install();
  assert.equal(item.provenance, "signed");

  await store.commit("notes", { enabled: true, nativeApproval: item.digest });
  assert.equal(store.get("notes").enabled, true);
  appendFileSync(join(f.storeDir, "installed/notes/1.0.0/server/index.mjs"), "\nevil()");
  const reopened = f.open().resolve("notes");
  assert.equal(reopened.enabled, false);
  assert.match(reopened.error, /changed/);
  rmSync(join(f.storeDir, "receipts"), { recursive: true });
  assert.equal(f.open().resolve("notes").enabled, false);
  assert.equal((await f.open().remove("notes")).removed, true);
  assert.equal((await install()).enabled, false);
});

test("Removal keeps project data and reveals the bundled version", async (t) => {
  const f = setup(t, { builtins: ["notes"] });
  const store = f.open();
  await store.writeStorage("notes", "library", "default", "key", "value");
  await assert.rejects(store.remove("notes"), { code: "BUILTIN" });
  const upgrade = await pack(f.dir, "upgrade", "notes", { version: "1.1.0" });
  await store.install({ source: "package", path: upgrade.path });
  assert.deepEqual([store.get("notes").version, store.get("notes").source], ["1.1.0", "installed"]);
  assert.equal((await store.remove("notes")).revision, store.revision());
  assert.deepEqual(
    [store.get("notes").version, store.get("notes").source, store.get("notes").enabled],
    ["1.0.0", "builtin", false],
  );
  assert.equal(existsSync(join(f.storeDir, "installed/notes")), false);
  assert.deepEqual(store.readStorage("notes", "library", "default"), { key: "value" });
});

test("Storage is separate per extension, library and project, and has limits", async (t) => {
  const f = setup(t, { builtins: ["notes", "review"] });
  const store = f.open();
  const write = (key, value, project = "default") =>
    store.writeStorage("notes", "lib", project, key, value);
  assert.deepEqual(store.readStorage("notes", "lib", "default"), {});
  await write("a", "1");
  await write("__proto__", "2");
  assert.deepEqual(Object.entries(store.readStorage("notes", "lib", "default")), [
    ["a", "1"],
    ["__proto__", "2"],
  ]);
  await write("a", null);
  assert.deepEqual(Object.keys(store.readStorage("notes", "lib", "default")), ["__proto__"]);
  for (const [id, library, project] of [
    ["review", "lib", "default"],
    ["notes", "other", "default"],
    ["notes", "lib", "second"],
  ])
    assert.deepEqual(store.readStorage(id, library, project), {});
  await assert.rejects(write("k".repeat(129), "1"));
  await assert.rejects(write("", "1"));
  await assert.rejects(write("a", 1));
  await assert.rejects(write("a", "é".repeat(9000)), { status: 413 });
  await assert.rejects(write("a", "1", "../other"));
  for (let i = 0; i < 15; i++) await write("k" + i, "x".repeat(16 * 1024), "full");
  await assert.rejects(
    (async () => {
      for (let i = 15; i < 17; i++) await write("k" + i, "x".repeat(16 * 1024), "full");
    })(),
    { status: 413 },
  );
  writeFileSync(join(f.storeDir, "data/notes/lib/default/storage.json"), "{");
  assert.deepEqual(store.readStorage("notes", "lib", "default"), {});
});

test("Each project's unfinished jobs are replaced as a whole", async (t) => {
  const f = setup(t, { builtins: ["notes"] });
  const store = f.open();
  const job = (projectId, key) => ({ projectId, key, blocksLifecycle: true });
  const read = () => store.readJobs("notes").map((item) => item.key);
  await store.writeJobs("notes", "lib", "default", [job("default", "a"), job("default", "b")]);
  await store.writeJobs("notes", "lib", "second", [job("second", "c")]);
  await store.writeJobs("notes", "lib", "default", [job("default", "d")]);
  assert.deepEqual(read(), ["d", "c"]);
  assert.equal(store.readJobs("notes")[0].libraryId, "lib");
  await store.writeJobs("notes", "lib", "default", []);
  await store.writeJobs("notes", "lib", "default", []);
  assert.deepEqual(read(), ["c"]);
  await assert.rejects(store.writeJobs("notes", "lib", "../x", []));
  // An unreadable record cannot prove that paid work has finished.
  writeFileSync(join(f.storeDir, "jobs/notes/lib/second.json"), "{");
  assert.deepEqual(
    store.readJobs("notes").map((item) => item.blocksLifecycle),
    [true],
  );
});

test("Two processes never lose an update, and a dead owner's lock is recovered", async (t) => {
  const f = setup(t, { builtins: ["notes", "review"] });
  const store = f.open();
  const script = join(f.dir, "writer.mjs");
  writeFileSync(
    script,
    `import { createStore } from ${JSON.stringify(new URL("./store.mjs", import.meta.url).href)};
const [root, storeDir, id] = process.argv.slice(2);
const store = createStore({ root, storeDir });
for (let i = 0; i < 10; i++) await store.commit(id, { enabled: i % 2 === 0 });`,
  );
  const children = ["notes", "review"].map((id) => fork(script, [f.root, f.storeDir, id]));
  const codes = await Promise.all(children.map(async (child) => (await once(child, "exit"))[0]));
  assert.deepEqual(codes, [0, 0]);
  assert.equal(store.revision(), 21);

  writeFiles(f.storeDir, { "lock/owner.json": { pid: children[0].pid, token: "old" } });
  await store.commit("notes", { enabled: true, nativeApproval: store.get("notes").digest });
  assert.equal(store.get("notes").enabled, true);
  writeFiles(f.storeDir, { "lock/owner.json": { pid: process.pid, token: "live" } });
  await assert.rejects(f.open({ lockTimeout: 50 }).commit("notes", { enabled: false }), {
    code: "STORE_BUSY",
  });
  rmSync(join(f.storeDir, "lock"), { recursive: true });
  await assert.rejects(f.open({ readOnly: true }).commit("notes", {}), /read-only/);
});

test("Damaged state is reported and left in place", (t) => {
  const f = setup(t);
  f.open();
  const file = join(f.storeDir, "state.json");
  for (const text of [
    "{",
    '{"format":1}',
    '{"format":2,"revision":1,"extensions":{"notes":{"source":"installed","version":"../../x"}}}',
  ]) {
    writeFileSync(file, text);
    assert.throws(() => f.open(), { code: "STORE_DAMAGED" });
    assert.equal(readFileSync(file, "utf8"), text);
  }
});
