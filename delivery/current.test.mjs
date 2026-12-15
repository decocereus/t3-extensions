// Updates real packaged installations from a signed local feed. No network, desktop app or launchd.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { unitOf } from "../scripts/companion.mjs";
import { companionPath, currentPath } from "../scripts/current.mjs";
import { readJSON } from "../scripts/upstream-lib.mjs";
import { activateRelease, prepareRelease, waitForRestart } from "../host/web/desktopSync.ts";
import { installation } from "./update-fixture.mjs";

const version = "0.1.17";
const newer = "0.1.18";
const upstream = (u) => join(u.dir, "scripts/upstream.mjs");

// Installs one release and publishes a second one that changes every kind of file.
function setup(t) {
  const u = installation(t);
  u.setDesktop(version);
  const first = u.release(version);
  u.install(first);
  return { u, first };
}
function change(u) {
  u.write("host/added.mjs", "export {};\n");
  u.write("host/web/added.ts", "export {};\n");
  u.write("tools/ignored.md", "not packaged");
  rmSync(join(u.source, "docs"), { recursive: true });
}
const isFirst = (u, { entry, index }) => {
  assert.equal(u.digest(), entry.companion.digest);
  assert.equal(u.index(), index);
  assert.equal(u.pin(), entry.tag);
  assert.ok(existsSync(join(u.dir, "docs/old.md")));
  assert.ok(!existsSync(join(u.dir, "host/added.mjs")));
  assert.equal(readFileSync(join(u.dir, "runtime/keep"), "utf8"), "runtime");
  assert.equal(readFileSync(join(u.dir, "plugins/mine/notes.txt"), "utf8"), "mine");
};
const isSecond = (u, { entry, index }) => {
  assert.equal(u.digest(), entry.companion.digest);
  assert.equal(u.index(), index);
  assert.equal(u.pin(), entry.tag);
  assert.ok(!existsSync(join(u.dir, "docs")));
  assert.ok(existsSync(join(u.dir, "host/added.mjs")));
  assert.equal(readFileSync(join(u.dir, "runtime/keep"), "utf8"), "runtime");
  assert.equal(readFileSync(join(u.dir, "plugins/mine/notes.txt"), "utf8"), "mine");
};
const work = (u) => readdirSync(join(u.dir, ".updates")).sort();

test("A running companion finds, installs and rolls back a release at the same T3 version", async (t) => {
  const { u, first } = setup(t);
  const child = u.launch();
  await u.ready(null);
  // The first check starts by itself.
  const idle = await u.until(async () => {
    const { updates } = await u.call("upstream");
    return updates.checkedAt && updates;
  }, "the first check");
  assert.equal(idle.error, "");
  assert.deepEqual(idle.releases, {});
  await u.call("projects", { name: "Kept" });

  change(u);
  const second = u.release(version);
  const found = await u.call("upstream/check", {});
  const { revision, builtAt } = second.entry.companion;
  assert.deepEqual(found.updates.releases, { [version]: { kind: "release", revision, builtAt } });
  assert.equal(found.ready, null);
  isFirst(u, first);

  await u.call("upstream/prepare", { version });
  const ready = await u.settled();
  assert.equal(ready.error, "");
  assert.equal(ready.ready, "v" + version);
  assert.equal(ready.kind, "release");
  isFirst(u, first);

  // Unfinished paid work blocks the restart, exactly as it blocks an extension change.
  const jobs = u.at("store/jobs/demo/library");
  mkdirSync(jobs, { recursive: true });
  writeFileSync(join(jobs, "default.json"), JSON.stringify([{ key: "x", blocksLifecycle: true }]));
  await assert.rejects(
    u.call("upstream/apply", { version, build: ready.build }),
    /Demo has unfinished work/,
  );
  assert.equal((await u.call("upstream")).phase, "idle");
  rmSync(jobs, { recursive: true });

  await assert.rejects(u.call("upstream/apply", { version, build: "other" }), /build changed/);
  await assert.rejects(u.call("upstream/apply", { version: newer }), /Could not match/);
  isFirst(u, first);

  const before = u.url();
  const applying = await u.call("upstream/apply", { version, build: ready.build });
  assert.equal(applying.restarting, true);
  await u.ready(before);
  const open = async () => async () => u.call("upstream");
  const done = await waitForRestart(ready.build, open, async () => {});
  assert.equal(done.error, "");
  assert.equal(done.rollbackKind, "release");
  isSecond(u, second);
  assert.deepEqual((await u.call("upstream/check", {})).updates.releases, {});
  assert.ok((await u.call("projects")).projects.some((item) => item.name === "Kept"));
  assert.deepEqual(
    (await u.call("projects")).extensions.map(({ id, enabled }) => [id, enabled]),
    [["demo", true]],
  );
  // Only the rollback and the newest record revision remain.
  assert.deepEqual(
    work(u).map((name) => name.replace(/-.*/, "")),
    ["backup", "current.json", "previous.json"],
  );

  // The command line asks the running companion to do it.
  const back = await u.run([upstream(u), "rollback"]);
  assert.ok(back.ok, back.output);
  isFirst(u, first);
  await u.settled();
  const again = await u.run([upstream(u), "rollback"]);
  assert.ok(again.ok, again.output);
  isSecond(u, second);

  child.kill("SIGTERM");
  assert.equal((await child.exited).code, 0);
  assert.equal(u.url(), null);
});

test("A T3 update stages its exact companion and frontend, then activates after the restart", async (t) => {
  const { u, first } = setup(t);
  // Under launchd the companion only exits with an error code, and launchd starts it again.
  const service = { XPC_SERVICE_NAME: "local.t3-studio.companion.test" };
  const exit = u.launch(service).exited.then((result) => {
    if (result.code === 75) u.launch(service);
    return result;
  });
  await u.ready(null);
  // The new T3 version needs another patch, so no frontend exists for the installed host.
  change(u);
  const second = u.release(newer);
  const request = (action, body) => u.call("upstream" + (action ? "/" + action : ""), body);
  const release = await prepareRelease(version, newer, request, () => u.settled());
  isFirst(u, first);
  await assert.rejects(u.call("upstream/apply", { version: newer }), /Could not match/);
  u.setDesktop(newer);
  const restarted = (build) =>
    waitForRestart(
      build,
      async () => request,
      () => new Promise((done) => setTimeout(done, 200)),
    );
  assert.equal(await activateRelease(release, newer, request, undefined, restarted), true);
  assert.deepEqual(await exit, { code: 75, signal: null });
  isSecond(u, second);
});

test("Nothing is downloaded or changed for replays, downgrades, edits and bad signatures", async (t) => {
  const { u, first } = setup(t);
  const prepare = () => u.run([upstream(u), "prepare", "--installed", version]);
  const old = u.record();
  change(u);
  const second = u.release(version);
  const changed = u.record();

  // The same commit time or an older one is never newer than what is installed.
  const { companion } = second.entry;
  const older = { ...second.entry, companion: { ...companion, builtAt: 1 } };
  u.publishRecord({ ...changed, revision: 3, releases: [older] });
  assert.ok((await prepare()).ok);
  // Only the frontend for the installed host is prepared, as before this record existed.
  assert.equal(readJSON(join(u.dir, ".updates/pending.json")).kind, undefined);

  u.publishRecord({ ...old, revision: 2 });
  assert.match((await prepare()).output, /older release record/);

  u.publishRecord({ ...changed, revision: 4 });
  const record = join(u.feed, currentPath);
  const signed = readFileSync(record, "utf8");
  writeFileSync(record, signed.replace(companion.digest, "0".repeat(64)));
  assert.match((await prepare()).output, /Invalid release signature/);
  writeFileSync(record, signed);

  const file = join(u.feed, companionPath(companion.sha256));
  const bytes = readFileSync(file);
  writeFileSync(file, Buffer.concat([bytes.subarray(0, -1), Buffer.from([bytes.at(-1) ^ 1])]));
  assert.match((await prepare()).output, /checksum mismatch/);
  writeFileSync(file, bytes);

  const edited = join(u.dir, "host/errors.mjs");
  const text = readFileSync(edited, "utf8");
  writeFileSync(edited, text + "// mine\n");
  assert.match((await prepare()).output, /Local changes detected in host\/errors\.mjs/);
  writeFileSync(edited, text);
  isFirst(u, first);

  // A stopped companion can be updated from the command line too.
  assert.ok((await prepare()).ok);
  const apply = () => u.run([upstream(u), "apply", "--installed", version]);
  u.setDesktop(newer);
  assert.match((await apply()).output, /Could not match/);
  u.setDesktop(version);
  writeFileSync(edited, text + "// mine\n");
  assert.match((await apply()).output, /Local changes detected/);
  writeFileSync(edited, text);
  isFirst(u, first);
  const applied = await apply();
  assert.ok(applied.ok, applied.output);
  isSecond(u, second);
});

test("A companion that fails its start check is never installed", async (t) => {
  const { u, first } = setup(t);
  change(u);
  u.write("host/server.mjs", 'throw Error("broken build");\n');
  u.release(version);
  u.launch();
  await u.ready(null);
  const url = u.url();
  await u.call("upstream/prepare", { version });
  const state = await u.settled();
  assert.match(state.error, /start check|did not/i);
  assert.equal(state.ready, null);
  assert.equal(u.url(), url);
  isFirst(u, first);
  assert.deepEqual(work(u), ["current.json"]);
});

test("A companion that passes the check but cannot run is replaced by the previous release", async (t) => {
  const { u, first } = setup(t);
  change(u);
  const server = readFileSync(join(u.source, "host/server.mjs"), "utf8");
  const broken = server.replace(
    "if (resumeSwitch()) return restart();",
    'if (resumeSwitch()) return restart();\n  if (values.store) throw Error("cannot run here");',
  );
  assert.notEqual(broken, server);
  u.write("host/server.mjs", broken);
  u.release(version);
  const child = u.launch();
  await u.ready(null);
  await u.call("upstream/prepare", { version });
  const { build } = await u.settled();
  const before = u.url();
  await u.call("upstream/apply", { version, build });
  await u.ready(before);
  const state = await u.settled();
  assert.match(state.error, /could not start, so the previous one was restored/);
  assert.equal(state.ready, null);
  isFirst(u, first);
  child.kill("SIGTERM");
  assert.equal((await child.exited).code, 0);
});

test("A switch interrupted at any move is undone", async (t) => {
  const { u, first } = setup(t);
  change(u);
  const second = u.release(version);
  const prepare = [upstream(u), "prepare", "--installed", version];
  const apply = [upstream(u), "apply", "--installed", version];
  assert.ok((await u.run(prepare)).ok);
  let move = 1;
  for (; ; move++) {
    const stopped = await u.run(apply, { TEST_STOP_AT_MOVE: move });
    if (stopped.signal !== "SIGKILL") {
      assert.ok(stopped.ok, stopped.output);
      break;
    }
    // The copy in .updates works even when scripts/ or host/ is missing.
    const recovered = await u.run([join(u.dir, ".updates/recover.mjs")]);
    assert.ok(recovered.ok, move + " " + recovered.output);
    isFirst(u, first);
    assert.ok(!work(u).includes("lock"));
  }
  assert.ok(move > 25, "expected moves in both halves, saw " + move);
  isSecond(u, second);

  // Undone by hand before the companion confirmed it.
  assert.ok((await u.run([upstream(u), "recover"])).ok);
  isFirst(u, first);
  assert.match((await u.run(apply)).output, /Prepare a frontend first/);
});

test("Packages can only own their own folders and root files", () => {
  assert.equal(unitOf("host/web/a.ts"), "host");
  assert.equal(unitOf("plugins/studio/plugin.json"), "plugins/studio");
  assert.equal(unitOf("Read Me.txt"), "Read Me.txt");
  for (const path of [
    "Frontend/index.html",
    "runtime/node",
    "frontend",
    "host",
    "plugins/a",
    "../x",
    "host/../x",
    ".updates/lock",
    "/etc/x",
    "host//x",
  ])
    assert.throws(() => unitOf(path), /Invalid companion path/, path);
});
