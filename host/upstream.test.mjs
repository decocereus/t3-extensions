import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  lstatSync,
} from "node:fs";
import {
  installedVersion,
  promote,
  readJSON,
  receipt,
  repo,
  resolveRelease,
  seal,
  signature,
  verify,
  verifyHost,
  writeJSON,
} from "../scripts/upstream-lib.mjs";
import { updates } from "./updates.mjs";
import { start } from "./server.mjs";

const version = "0.1.17-nightly.20261213.6145";
const sha = "a".repeat(40);
const next = { tag: "v" + version, commit: sha, repo };
const old = { tag: "v0.1.16", commit: "b".repeat(40), repo };
function temp(t) {
  const path = mkdtempSync(join(tmpdir(), "t3-release-"));
  t.after(() => rmSync(path, { force: true, recursive: true }));
  return path;
}
function fixture(t) {
  const dir = temp(t);
  const output = join(dir, "Frontend");
  const candidate = join(dir, "new");
  const backup = join(dir, "backup");
  const live = join(dir, "live");
  symlinkSync(live, output);
  for (const [path, pin] of [
    [live, old],
    [candidate, next],
  ]) {
    mkdirSync(join(path, "assets"), { recursive: true });
    writeFileSync(join(path, "index.html"), pin.tag);
    writeFileSync(join(path, "assets", pin.tag), pin.commit);
    seal(path, pin, "c".repeat(64));
    if (pin === old) {
      // The installed build carries a v1 receipt, which must stay usable for backup and rollback.
      const file = join(path, receipt);
      const { files } = readJSON(file);
      writeJSON(file, { ...pin, plugins: ["studio", "clips"], files });
    }
  }
  writeFileSync(join(output, "studio-connect.json"), "private");
  return { output, candidate, backup, expected: signature(output) };
}
test("Only the exact desktop release is selected, including peeled tags", () => {
  const ref = "refs/tags/v" + version;
  assert.deepEqual(
    resolveRelease(version, () => sha + "\t" + ref),
    next,
  );
  assert.deepEqual(
    resolveRelease(version, () => old.commit + "\t" + ref + "\n" + sha + "\t" + ref + "^{}"),
    next,
  );
  assert.throws(() => resolveRelease(version, () => sha + "\t" + ref + "1"), /No matching/);
  assert.throws(() => resolveRelease("main", () => assert.fail()), /Expected/);
  const read = (p) => (p.includes("Nightly") ? version : "0.1.16");
  assert.equal(installedVersion(version, read), version);
  assert.throws(() => installedVersion(undefined, read), /Could not match/);
  assert.throws(() => installedVersion("1.0.0", read), /Could not match/);
});
test("Update and rollback preserve the watched folder and never copy the private connection", (t) => {
  const f = fixture(t);
  promote(f);
  assert.equal(verify(f.output).tag, next.tag);
  assert.equal(verify(f.backup).tag, old.tag);
  assert.ok(!existsSync(join(f.backup, "studio-connect.json")));
  assert.ok(!existsSync(join(f.output, "assets", old.tag)));
  promote({ ...f, candidate: f.backup, backup: f.backup + "2", expected: signature(f.output) });
  assert.equal(signature(f.output), f.expected);
  assert.ok(lstatSync(f.output).isSymbolicLink());
  assert.equal(readFileSync(join(f.output, "studio-connect.json"), "utf8"), "private");
});
test("Receipts name the host they were built from and reject unknown formats", (t) => {
  const f = fixture(t);
  const meta = verifyHost(f.candidate, "c".repeat(64));
  assert.deepEqual(meta, { ...next, format: 2, protocol: 2, hostDigest: "c".repeat(64) });
  assert.throws(() => verifyHost(f.candidate, "d".repeat(64)), /different Tools host/);
  assert.throws(() => verifyHost(f.output, "c".repeat(64)), /different Tools host/);
  assert.throws(() => seal(f.candidate, next, ["studio"]), /host digest/);
  const file = join(f.candidate, receipt);
  writeJSON(file, { ...readJSON(file), format: 3 });
  assert.throws(() => verify(f.candidate), /Unsupported/);
});
test("Changed, extra, stale and incomplete files block the switch", (t) => {
  const f = fixture(t);
  assert.throws(() => promote({ ...f, expected: "stale" }), /changed/);
  const extra = join(f.output, "my-overlay");
  writeFileSync(extra, "custom");
  assert.throws(() => promote(f), /Local changes/);
  rmSync(extra);
  writeFileSync(join(f.candidate, "index.html"), "corrupt");
  assert.throws(() => promote(f), /Local changes/);
  writeFileSync(join(f.candidate, "index.html"), next.tag);
  writeFileSync(join(f.output, "index.html"), "custom");
  assert.throws(() => promote(f), /Local changes/);
  assert.equal(readFileSync(join(f.output, "index.html"), "utf8"), "custom");
  assert.ok(!existsSync(f.backup));
});
test("A failed metadata write restores the original build", (t) => {
  const f = fixture(t);
  assert.throws(
    () =>
      promote({
        ...f,
        finish() {
          throw Error("write failed");
        },
      }),
    /write failed/,
  );
  assert.equal(verify(f.output).tag, old.tag);
  assert.equal(signature(f.output), f.expected);
});
test("The update route rejects concurrent prepares, uninstalled versions and active media jobs", async (t) => {
  const dir = temp(t);
  const child = Object.assign(new EventEmitter(), { stderr: new PassThrough() });
  const updater = updates({
    launch: () => child,
    installed: (v) => installedVersion(v, () => version),
    state: () => ({ ready: next.tag }),
  });
  const file = join(dir, "connect.json");
  const plugins = new Map([
    ["test", { id: "test", open: () => ({ busy: () => true, handle: ({ reply }) => reply({}) }) }],
  ]);
  const server = start(join(dir, "project"), file, undefined, plugins, updater);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, "listening");
  const { url } = JSON.parse(readFileSync(file));
  const post = (action, v = version) =>
    fetch(url + "upstream/" + action, { method: "POST", body: JSON.stringify({ version: v }) });
  assert.equal((await post("prepare", "0.0.1")).status, 400);
  assert.equal((await post("prepare")).status, 202);
  assert.equal((await post("prepare")).status, 400);
  assert.equal((await (await fetch(url + "upstream")).json()).phase, "building");
  child.stderr.write("patch incompatible");
  child.emit("close", 1);
  assert.equal(updater.snapshot().error, "patch incompatible");
  await fetch(url + "plugins/test/state");
  assert.match((await (await post("apply")).json()).error, /media jobs/);
});

test("The desktop prepares the next public tag, but only the installed version can activate it", () => {
  const commands = [];
  const child = Object.assign(new EventEmitter(), { stderr: new PassThrough() });
  const manager = updates({
    installed: (v) => installedVersion(v, () => old.tag.slice(1)),
    launch: (_command, args) => {
      commands.push(args.slice(1));
      return child;
    },
    state: () => ({ ready: next.tag, build: "approval" }),
  });
  assert.throws(() => manager.begin("stage", version, "0.0.0"), /match/);
  assert.throws(() => manager.begin("stage", "main", old.tag), /Expected/);
  manager.begin("stage", version, old.tag);
  assert.deepEqual(commands, [["prepare", "--version", version]]);
  child.emit("close", 0);
  assert.throws(() => manager.begin("apply", version), /match/);
  assert.throws(() => manager.begin("apply", old.tag, undefined, "stale"), /changed/);
  assert.equal(commands.length, 1);
});

test("Native install stages before restart and applies exactly the verified build after restart", async () => {
  const { prepareRelease, activateRelease } = await import("./web/desktopSync.ts");
  const commands = [];
  const current = old.tag.slice(1);
  const initial = {
    pin: old.tag,
    phase: "idle",
    error: "",
    ready: next.tag,
    build: "digest",
    processing: false,
  };
  let status = initial;
  const request = async (action, payload) => {
    if (action) commands.push([action, payload]);
    if (action === "stage") return { ...initial, phase: "building" };
    if (action === "apply") {
      status = { ...initial, pin: next.tag, ready: null };
      return { ...initial, phase: "applying" };
    }
    return status;
  };
  const pause = async () => {};
  const release = await prepareRelease(current, version, request, pause);
  assert.deepEqual(commands, [["stage", { current, version }]]);
  assert.equal(await activateRelease(release, current, request, pause), false);
  assert.equal(await activateRelease(release, "1.2.3", request, pause), false);
  status = { ...initial, build: "replaced" };
  assert.equal(await activateRelease(release, version, request, pause), false);
  status = { ...initial, processing: true };
  assert.equal(await activateRelease(release, version, request, pause), false);
  assert.equal(commands.length, 1);
  status = initial;
  assert.equal(await activateRelease(release, version, request, pause), true);
  assert.deepEqual(commands[1], ["apply", { version, build: "digest" }]);
  await assert.rejects(
    prepareRelease(
      current,
      version,
      async () => ({ ...initial, error: "incompatible patch" }),
      pause,
    ),
    /incompatible patch/,
  );
});
