import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { assess } from "../scripts/companion.mjs";
import { createDiscovery, extensionUpdates } from "./discovery.mjs";
import { start } from "./server.mjs";
import { updates } from "./updates.mjs";
import { findCatalogUpdate, updateStep } from "./web/state.ts";

const version = "0.1.17";
const tag = "v" + version;
const entry = {
  tag,
  commit: "a".repeat(40),
  overlay: "b".repeat(64),
  sha256: "c".repeat(64),
  bytes: 1,
  companion: {
    revision: "d".repeat(40),
    builtAt: 200,
    digest: "e".repeat(64),
    sha256: "f".repeat(64),
    bytes: 1,
    hostVersion: "2.0.0",
    node: 26,
  },
};
const about = { revision: entry.companion.revision, builtAt: 200 };

test("A signed entry is offered only when it is newer and this installation can take it", () => {
  const local = { managed: true, source: false, builtAt: 100, digest: "0".repeat(64) };
  const active = { tag, hostDigest: "0".repeat(64) };
  assert.deepEqual(assess(entry, local, active), { ...about, kind: "release" });
  assert.equal(assess(entry, { ...local, builtAt: 200 }, active), null);
  assert.equal(assess(entry, { ...local, builtAt: 300 }, active), null);
  assert.equal(assess(undefined, local, active), null);
  const companion = { ...entry.companion, node: 99 };
  assert.equal(assess({ ...entry, companion }, local, active).kind, "manual");
  // The installed companion already matches, so only the frontend can differ.
  const same = { ...local, builtAt: 200, digest: entry.companion.digest };
  assert.equal(assess(entry, same, active).kind, "frontend");
  assert.equal(assess(entry, same, { tag, hostDigest: entry.overlay }), null);
  // A source checkout updates with Git. A package without a receipt needs a new package once.
  assert.equal(assess(entry, { managed: false, source: true }, active), null);
  assert.equal(assess(entry, { managed: false, source: false }, active).kind, "manual");
});

test("Extension updates need a newer version that this host supports", () => {
  const listed = (id, version, t3Host = "^2.0.0") => ({
    id,
    name: id,
    version,
    engines: { t3Host },
  });
  const installed = [
    { id: "a", version: "1.0.0" },
    { id: "b", version: "1.0.0", candidate: { version: "1.1.0" } },
    { id: "c", version: "1.0.0" },
    { id: "d", version: "2.0.0" },
  ];
  const catalog = [
    listed("a", "1.0.1"),
    listed("b", "1.1.0"),
    listed("c", "2.0.0", "^2.9.0"),
    listed("d", "2.0.0-beta.1"),
    listed("new", "1.0.0"),
  ];
  assert.deepEqual(extensionUpdates(installed, catalog), [
    { id: "a", name: "a", version: "1.0.1" },
  ]);
  const newer = { id: "a", name: "A", version: "1.0.1", trust: "web" };
  assert.equal(findCatalogUpdate(installed[0], [newer]), newer);
  assert.equal(findCatalogUpdate(installed[0], [{ ...newer, supported: false }]), undefined);
});

test("Checks run at startup and on a schedule, retry sooner offline and keep the last result", async () => {
  let time = 0;
  let online = true;
  let reads = 0;
  const found = { ...about, kind: "release" };
  const discovery = createDiscovery({
    extensions: () => [{ id: "a", version: "1.0.0" }],
    config: () => ({}),
    current: async () => {
      reads++;
      if (!online) throw Error("The feed is offline.");
      return { releases: [entry] };
    },
    catalog: async () => [{ id: "a", name: "A", version: "1.0.1", engines: { t3Host: "^2.0.0" } }],
    compare: () => found,
    interval: 1000,
    retry: 100,
    tick: 2,
    now: () => time,
  });
  const reach = async (count) => {
    for (let i = 0; i < 200 && reads < count; i++) await delay(2);
    await delay(10);
    assert.equal(reads, count);
  };
  discovery.start();
  try {
    await reach(1);
    const { releases, extensions, error } = discovery.snapshot();
    assert.deepEqual(releases, { [version]: found });
    assert.deepEqual(extensions, [{ id: "a", name: "A", version: "1.0.1" }]);
    assert.equal(error, "");
    time = 999;
    await reach(1);
    online = false;
    time = 1000;
    await reach(2);
    assert.match(discovery.snapshot().error, /offline/);
    assert.deepEqual(discovery.snapshot().releases, { [version]: found });
    online = true;
    time = 1100;
    await reach(3);
    assert.equal(discovery.snapshot().error, "");
    await Promise.all([discovery.check(), discovery.check()]);
    assert.equal(reads, 4);
  } finally {
    discovery.stop();
  }
});

test("A Mac that is not enrolled never contacts a feed", async () => {
  const refuse = () => assert.fail("No feed is configured.");
  const discovery = createDiscovery({
    extensions: () => [],
    config: () => null,
    current: refuse,
    catalog: refuse,
  });
  await discovery.check();
  assert.deepEqual(discovery.snapshot().releases, {});
});

test("The host shows one step at a time for the running T3 version", () => {
  const idle = { phase: "idle", pin: tag, ready: null, build: null, error: "", processing: false };
  const offer = (kind) => ({
    ...idle,
    updates: { releases: { [version]: { ...about, kind } }, extensions: [] },
  });
  assert.equal(updateStep(undefined, undefined, false), "none");
  assert.equal(updateStep(idle, version, false), "none");
  assert.equal(updateStep(offer("release"), version, false), "prepare");
  assert.equal(updateStep(offer("manual"), version, false), "manual");
  assert.equal(updateStep(offer("release"), "0.1.18", false), "none");
  assert.equal(updateStep({ ...idle, pin: "v0.1.16" }, version, true), "prepare");
  assert.equal(updateStep(idle, version, true), "reload");
  assert.equal(updateStep({ ...offer("release"), ready: tag }, version, false), "install");
  assert.equal(updateStep({ ...idle, phase: "building" }, version, false), "building");
  assert.equal(updateStep({ ...idle, phase: "applying" }, version, false), "installing");
});

test("Work that starts just before a restart cancels it, and changes are refused once it is certain", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "t3-restart-"));
  const handed = [];
  const checks = [];
  const plugins = new Map([
    [
      "test",
      {
        id: "test",
        open: () => ({
          busy: () => checks.shift() ?? false,
          handle: ({ reply }) => reply({}),
        }),
      },
    ],
  ]);
  const updater = updates({
    installed: (value) => value,
    launch: () => assert.fail("A release never runs in a child process."),
    state: () => ({ ready: tag, build: "x", kind: "release", failure: "" }),
    handoff: (action) => handed.push(action),
    forget() {},
  });
  const file = join(dir, "connect.json");
  const server = start(join(dir, "project"), file, undefined, plugins, updater);
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  await once(server, "listening");
  const { url } = JSON.parse(readFileSync(file));
  const apply = () =>
    fetch(url + "upstream/apply", {
      method: "POST",
      body: JSON.stringify({ version, build: "x" }),
    });
  await fetch(url + "plugins/test/state");
  checks.push(false, true);
  assert.equal((await apply()).status, 409);
  assert.equal(updater.snapshot().phase, "idle");
  assert.deepEqual(handed, []);

  const accepted = await apply();
  assert.equal(accepted.status, 202);
  assert.equal((await accepted.json()).restarting, true);
  const refused = await fetch(url + "plugins/test/state", { method: "POST", body: "{}" });
  assert.equal(refused.status, 409);
  assert.deepEqual(handed, ["apply"]);
});
