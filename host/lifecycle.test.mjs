import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extension, temporary, writeFiles } from "./fixtures.mjs";
import { createLifecycle } from "./lifecycle.mjs";
import { packExtension } from "./package.mjs";
import { createStore } from "./store.mjs";

// Records calls in order and behaves like a supervisor with one worker per extension.
function setup(t, { builtins = [], enabled = [] } = {}) {
  const dir = temporary(t);
  const root = join(dir, "repo");
  mkdirSync(join(root, "plugins"), { recursive: true });
  for (const id of builtins) extension(join(root, "plugins", id), id);
  const storeDir = join(dir, "store");
  const store = createStore({ root, storeDir, enabled });
  const calls = [];
  const running = new Map();
  const control = { jobs: [], busy: false, broken: new Set(), finishes: false };
  const runtime = {
    async activate(id) {
      const { version, enabled: allowed } = store.resolve(id);
      calls.push(`activate ${id} ${version}`);
      assert.equal(allowed, true);
      if (control.broken.has(version)) throw Error("crashed");
      running.set(id, "active");
    },
    busy: async () => control.busy,
    pendingJobs: async () => control.jobs,
    async drain(id, deadline) {
      calls.push(`drain ${id} ${deadline}`);
      if (running.has(id)) running.set(id, "draining");
      if (control.finishes) control.jobs = [];
      return { busy: control.busy, jobs: control.jobs };
    },
    async stop(id) {
      calls.push("stop " + id);
      running.delete(id);
    },
    revokeSessions: (id) => void calls.push("revoke " + id),
    execute: async (id, request) => ({ id, ...request }),
    status: (id) => running.get(id) ?? "idle",
  };
  const lifecycle = createLifecycle({ store, runtime });
  async function install(version, changes) {
    const source = extension(join(dir, version), "notes", { version, ...changes });
    const path = join(dir, version + ".t3ext");
    writeFileSync(path, await packExtension(source));
    return lifecycle.install({ source: "package", path });
  }
  const take = () => calls.splice(0);
  const find = (id = "notes") => lifecycle.list().find((item) => item.id === id);
  return { root, storeDir, store, lifecycle, control, calls, running, install, take, find };
}
const job = (changes) => ({
  projectId: "default",
  key: "a",
  kind: "export",
  status: "rendering",
  resumable: false,
  blocksLifecycle: true,
  ...changes,
});

test("Native code needs approval for the exact digest, then can be disabled and removed", async (t) => {
  const f = setup(t);
  const { digest } = await f.install("1.0.0");
  const enable = (options) => f.lifecycle.enable({ id: "notes", digest, ...options });
  await assert.rejects(enable(), { status: 403, code: "NATIVE_APPROVAL_REQUIRED" });
  await assert.rejects(enable({ allowNative: "yes" }), { status: 403 });
  await assert.rejects(enable({ allowNative: true, digest: "0".repeat(64) }), {
    status: 409,
    code: "DIGEST_MISMATCH",
  });
  await assert.rejects(enable({ allowNative: true, digest: undefined }), { status: 400 });
  assert.deepEqual(f.take(), []);
  const item = await enable({ allowNative: true });
  assert.deepEqual([item.enabled, item.nativeApproved, item.status], [true, true, "active"]);
  const revision = f.store.revision();
  await enable();
  assert.equal(f.store.revision(), revision);
  f.take();
  const disabled = await f.lifecycle.disable({ id: "notes" });
  assert.deepEqual([disabled.enabled, disabled.status], [false, "disabled"]);
  assert.deepEqual(f.take(), ["drain notes 0", "revoke notes", "stop notes", "revoke notes"]);
  // The approval still covers these bytes.
  await enable();
  const removed = await f.lifecycle.uninstall({ id: "notes" });
  assert.deepEqual(removed, { removed: true, revision: f.store.revision() });
  assert.deepEqual(f.lifecycle.list(), []);
  assert.equal(f.running.size, 0);
  await assert.rejects(f.lifecycle.disable({ id: "notes" }), { status: 404 });
});

test("A web extension needs no native approval", async (t) => {
  const f = setup(t);
  const { digest } = await f.install("1.0.0", { trust: "web" });
  const item = await f.lifecycle.enable({ id: "notes", digest });
  assert.deepEqual([item.enabled, item.nativeApproved], [true, false]);
});

test("An upgrade waits for approval while the approved version keeps running", async (t) => {
  const f = setup(t);
  const one = await f.install("1.0.0");
  await f.lifecycle.enable({ id: "notes", digest: one.digest, allowNative: true });
  await f.lifecycle.approveMcp({ id: "notes", approved: true, digest: one.digest });
  f.take();
  const two = await f.install("1.1.0");
  assert.deepEqual([two.version, two.enabled, two.nativeApproved], ["1.1.0", false, false]);
  assert.deepEqual(f.take(), []);
  assert.deepEqual([f.find().version, f.find().enabled], ["1.0.0", true]);
  const { name, version, digest, provenance, trust, permissions, contributes } = two;
  assert.deepEqual(f.find().candidate, {
    name,
    version,
    digest,
    provenance,
    trust,
    permissions,
    contributes,
  });
  await assert.rejects(f.lifecycle.enable({ id: "notes", digest: two.digest }), { status: 403 });

  f.control.jobs = [job()];
  const upgrade = () => f.lifecycle.enable({ id: "notes", digest: two.digest, allowNative: true });
  await assert.rejects(upgrade(), { status: 409, code: "EXTENSION_BUSY" });
  assert.deepEqual(f.take(), []);
  f.control.jobs = [];

  // A candidate that cannot start leaves both installed, with the old one running.
  f.control.broken.add("1.1.0");
  const revision = f.store.revision();
  await assert.rejects(upgrade(), { status: 503 });
  assert.deepEqual(
    [f.find().version, f.find().enabled, f.find().status],
    ["1.0.0", true, "active"],
  );
  assert.equal(f.find().mcpApproved, true);
  assert.equal(f.store.revision(), revision);
  assert.equal(f.find().candidate.version, "1.1.0");
  assert.equal(f.calls.at(-1), "activate notes 1.0.0");

  f.control.broken.clear();
  const item = await upgrade();
  assert.deepEqual(
    [item.version, item.enabled, item.mcpApproved, item.candidate],
    ["1.1.0", true, false, undefined],
  );
  assert.equal(existsSync(join(f.storeDir, "installed/notes/1.0.0")), false);
});

test("Unfinished work blocks every change, and draining can wait for it", async (t) => {
  const f = setup(t);
  const { digest } = await f.install("1.0.0");
  await f.lifecycle.enable({ id: "notes", digest, allowNative: true });
  const actions = [
    (drain) => f.lifecycle.disable({ id: "notes", drain }),
    (drain) => f.lifecycle.reload({ id: "notes", drain }),
    (drain) => f.lifecycle.uninstall({ id: "notes", drain }),
  ];
  for (const state of [{ busy: true }, { jobs: [job({ status: "interrupted" })] }])
    for (const action of actions)
      for (const drain of [false, true]) {
        Object.assign(f.control, { busy: false, jobs: [] }, state);
        f.take();
        await assert.rejects(action(drain), { status: 409, code: "EXTENSION_BUSY" });
        assert.ok(!f.calls.includes("stop notes"));
        assert.equal(f.running.get("notes"), "active");
        assert.equal(f.find().enabled, true);
      }
  Object.assign(f.control, { busy: false, jobs: [job()], finishes: true });
  assert.equal((await f.lifecycle.disable({ id: "notes", drain: true })).enabled, false);
  Object.assign(f.control, { jobs: [job({ blocksLifecycle: false })] });
  assert.equal((await f.lifecycle.uninstall({ id: "notes" })).removed, true);
});

test("Reload reads a bundled extension again and keeps its approval rules", async (t) => {
  const f = setup(t, { builtins: ["custom", "notes"], enabled: ["custom", "notes"] });
  for (const id of ["custom", "notes"])
    writeFiles(join(f.root, "plugins", id), { "server/extra.mjs": "export {}" });
  const before = f.find("notes").digest;
  await f.lifecycle.approveMcp({ id: "notes", approved: true, digest: before });
  const notes = await f.lifecycle.reload({ id: "notes" });
  assert.notEqual(notes.digest, before);
  assert.deepEqual([notes.enabled, notes.mcpApproved], [true, false]);
  await assert.rejects(f.lifecycle.reload({ id: "custom" }), { status: 403 });
  assert.equal(f.find("custom").enabled, false);
  await f.lifecycle.enable({ id: "custom", digest: f.find("custom").digest, allowNative: true });
  assert.equal(f.find("custom").enabled, true);
  await assert.rejects(f.lifecycle.uninstall({ id: "custom" }), { code: "BUILTIN" });
  await f.lifecycle.disable({ id: "custom" });
  await assert.rejects(f.lifecycle.reload({ id: "custom" }), { code: "EXTENSION_DISABLED" });
});

test("MCP approval is separate, exact and revocable", async (t) => {
  const f = setup(t, { builtins: ["studio"], enabled: ["studio"] });
  const { digest, mcpApproved } = f.find("studio");
  assert.equal(mcpApproved, false);
  const approve = (approved, value = digest) =>
    f.lifecycle.approveMcp({ id: "studio", approved, digest: value });
  await assert.rejects(approve(true, "0".repeat(64)), { status: 409 });
  await assert.rejects(approve("yes"), { status: 400 });
  assert.equal((await approve(true)).mcpApproved, true);
  assert.equal((await approve(false)).mcpApproved, false);
});

test("Commands run only for their enabled owner", async (t) => {
  const f = setup(t, { builtins: ["notes"], enabled: ["notes"] });
  const run = (command, args) => f.lifecycle.execute({ command, projectId: "default", args });
  assert.deepEqual(await run("notes.open"), { view: "notes.main" });
  assert.deepEqual(await run("notes.count", { a: 1 }), {
    id: "notes",
    command: "notes.count",
    projectId: "default",
    args: { a: 1 },
  });
  await assert.rejects(run("notes.count", []), { status: 400 });
  await assert.rejects(run("notes.missing"), { status: 404 });
  await f.lifecycle.disable({ id: "notes" });
  await assert.rejects(run("notes.count"), { status: 404 });
});
