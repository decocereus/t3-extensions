import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { claimStore } from "./owner.mjs";
import { isAlive } from "./store.mjs";
import { createSupervisor } from "./supervisor.mjs";
import { companion, manifest, temporary } from "./test-fixture.mjs";

const here = fileURLToPath(new URL("./", import.meta.url));
const sockets = () => readdirSync(process.env.TMPDIR).filter((name) => name.startsWith("t3e-"));
const eventually = (t, check) => t.waitFor(check, { interval: 25, timeout: 8000 });

test("A crash ends one extension's views, then its worker restarts beside the others", async (t) => {
  const f = await companion(t, [manifest("alpha"), manifest("beta")]);
  const { url, session, summary, ok } = await f.open();
  const secret = url.split("/")[3];
  const [alpha, beta] = [await session("alpha"), await session("beta")];
  const before = (await alpha.get("pid")).result;
  const other = (await beta.get("pid")).result;
  assert.notEqual(before.pid, other.pid);
  assert.notEqual(before.pid, process.pid);
  assert.ok(!JSON.stringify(before).includes(secret));
  assert.ok(!Object.keys(before.env).some((name) => /^(?:NODE_OPTIONS|T3_|NODE_TEST)/.test(name)));
  assert.match(before.dataDir, /\/data\/alpha\/[a-f0-9]{16}\/default$/);
  for (const dir of sockets()) {
    const path = join(process.env.TMPDIR, dir);
    assert.equal(statSync(path).mode & 0o777, 0o700);
    assert.equal(statSync(join(path, "w.sock")).mode & 0o777, 0o600);
    // The socket also needs its own secret.
    const status = execFileSync("curl", [
      "-s",
      "-o",
      "/dev/null",
      "-w",
      "%{http_code}",
      "--unix-socket",
      join(path, "w.sock"),
      "http://localhost/project/default/state",
    ]);
    assert.equal(String(status), "403");
  }

  const crashed = await alpha.rpc("rpc", { method: "POST", route: "crash" });
  assert.deepEqual([crashed.status, crashed.data.code], [503, "WORKER_UNAVAILABLE"]);
  assert.equal((await fetch(alpha.entryUrl)).status, 403);
  assert.equal((await beta.get("pid")).result.pid, other.pid);
  await eventually(t, async () => assert.equal((await summary("alpha")).status, "active"));
  const after = (await (await session("alpha")).get("pid")).result;
  assert.notEqual(after.pid, before.pid);
  assert.equal((await ok("GET", "health")).processing, false);
  await f.close();
  assert.deepEqual(sockets(), []);
  assert.equal(isAlive(after.pid), false);
  assert.equal(existsSync(join(f.storeDir, "owner.json")), false);
  assert.equal(existsSync(join(f.storeDir, "connection.json")), false);
  assert.equal(existsSync(f.connection), false);
});

test("Restarts stop after three failures, and reloading clears the failure", async (t) => {
  const dir = await temporary(t);
  const data = manifest("alpha");
  await mkdir(join(dir, "server"));
  const fails = "process.exit(1);";
  await writeFile(join(dir, "server/index.mjs"), "export const open = () => ({});");
  const extension = { ...data, dir, digest: "a", enabled: true, nativeApproved: true };
  const jobs = [];
  const revoked = [];
  const supervisor = createSupervisor({
    library: { id: "library", entries: () => [{ id: "default", name: "Main", path: dir }] },
    store: {
      storeDir: join(dir, "store"),
      resolve: () => extension,
      list: () => [extension],
      readJobs: () => jobs,
      writeJobs: async () => {},
    },
    delays: [10, 20, 30],
    log: () => {},
  });
  t.after(() => supervisor.close());
  supervisor.onRevoke((id) => revoked.push(id));
  await supervisor.activate("alpha");
  assert.equal(supervisor.status("alpha"), "active");
  const generation = supervisor.generation("alpha");
  await writeFile(join(dir, "server/index.mjs"), fails);
  const [pid] = execFileSync("pgrep", ["-P", String(process.pid), "-f", "ext-worker"], {
    encoding: "utf8",
  }).split("\n");
  process.kill(Number(pid), "SIGKILL");
  await eventually(t, async () => {
    assert.equal(supervisor.status("alpha"), "failed");
    await assert.rejects(
      supervisor.rpc("alpha", { projectId: "default", method: "GET", route: "a" }),
      {
        status: 503,
      },
    );
    assert.match(supervisor.error("alpha"), /could not start/);
  });
  assert.deepEqual(revoked, ["alpha"]);
  await assert.rejects(supervisor.activate("alpha"), { status: 503 });
  await writeFile(join(dir, "server/index.mjs"), "export const open = () => ({});");
  await supervisor.activate("alpha");
  assert.equal(supervisor.status("alpha"), "active");
  assert.ok(supervisor.generation("alpha") > generation);
  assert.equal(supervisor.error("alpha"), undefined);
  extension.nativeApproved = false;
  await assert.rejects(supervisor.openProject("alpha", "default"), {
    code: "NATIVE_APPROVAL_REQUIRED",
  });
});

test("Handoffs need both permissions and a real file from the current project's Clips folder", async (t) => {
  const sender = manifest("alpha");
  sender.permissions.push("handoff.send:beta", "handoff.send:gamma");
  const receiver = manifest("beta");
  receiver.permissions.push("handoff.receive");
  const f = await companion(t, [sender, receiver, manifest("gamma")]);
  const { session, ok, call } = await f.open();
  const project = await ok("POST", "projects", { name: "Other" });
  const folder = join(f.library, "Clips");
  await mkdir(folder);
  await mkdir(join(project.path, "Clips"));
  const file = join(folder, "a.mp4");
  await writeFile(file, "12345");
  await writeFile(join(project.path, "Clips", "b.mp4"), "other");
  await writeFile(join(f.library, "private"), "private");
  await symlink(join(f.library, "private"), join(folder, "link.mp4"));
  const alpha = await session("alpha");
  const send = async (to, path, name = "a.mp4") => {
    const params = {
      method: "POST",
      route: "send",
      data: { args: [to, { type: "video/mp4", path, name }] },
    };
    const { status, data } = await alpha.rpc("rpc", params);
    return status === 200 ? data.result : status;
  };
  assert.deepEqual(await send("beta", file), { name: "a.mp4", size: 5 });
  assert.equal(await send("gamma", file), 403);
  assert.equal(await send("alpha", file), 403);
  assert.equal(await send("missing", file), 404);
  for (const path of [
    join(f.library, "private"),
    join(folder, "../private"),
    join(folder, "link.mp4"),
    join(project.path, "Clips", "b.mp4"),
    folder,
    "/etc/hosts",
  ])
    assert.equal(await send("beta", path), 403, path);
  assert.equal(await send("beta", file, "../a.mp4"), 400);
  await ok("POST", "extensions/beta/disable", {});
  assert.equal(await send("beta", file), 404);
  const run = { command: "alpha.run" };
  assert.equal((await ok("POST", "commands/execute", run)).result.project, "default");
  assert.equal((await call("POST", "commands/execute", { ...run, projectId: "x" })).status, 404);
});

test("Running and unfinished work blocks changes, and draining waits for it", async (t) => {
  const f = await companion(t, [manifest("alpha")]);
  const { session, call, ok, summary } = await f.open();
  const view = await session("alpha");
  await view.post("work", { on: true });
  assert.equal((await ok("GET", "health")).processing, true);
  const refused = await call("POST", "extensions/alpha/disable", {});
  assert.deepEqual([refused.status, refused.data.code], [409, "EXTENSION_BUSY"]);
  assert.equal((await summary("alpha")).status, "active");
  // A refused change leaves the view usable.
  const draining = ok("POST", "extensions/alpha/disable", { drain: true });
  await eventually(t, async () => assert.equal((await summary("alpha")).status, "draining"));
  assert.equal((await view.post("echo", {})).code, "EXTENSION_DRAINING");
  assert.ok((await view.get("pid")).result);
  // Requests to cancel still reach the extension, which has no such route here.
  assert.equal((await view.rpc("rpc", { method: "POST", route: "cancel" })).status, 404);
  await writeFile(join(f.library, "done"), "");
  const disabled = await draining;
  assert.deepEqual([disabled.enabled, disabled.status], [false, "disabled"]);
  assert.equal((await fetch(view.entryUrl)).status, 403);
  assert.deepEqual(sockets(), []);
});

test("Only one companion owns a store, and a killed one leaves no worker behind", async (t) => {
  const f = await companion(t, [manifest("alpha", { events: ["onStartupFinished"] })]);
  const script = `
    import { start } from ${JSON.stringify(join(here, "server.mjs"))};
    const [library, connection, storeDir, root] = process.argv.slice(1);
    start(library, connection, undefined, ["alpha"], null, { storeDir, root });
  `;
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", script, f.library, f.connection, f.storeDir, f.root],
    { stdio: "ignore" },
  );
  t.after(() => child.kill("SIGKILL"));
  await eventually(t, () => assert.ok(existsSync(f.connection)));
  assert.equal(JSON.parse(await readFile(join(f.storeDir, "owner.json"), "utf8")).pid, child.pid);
  await assert.rejects(f.open(), { code: "STORE_OWNED" });
  const { url } = JSON.parse(await readFile(f.connection, "utf8"));
  const { pid } = await (await fetch(url + "plugins/alpha/pid")).json();
  assert.equal(isAlive(pid), true);
  child.kill("SIGKILL");
  await eventually(t, () => assert.equal(isAlive(pid), false));
  await eventually(t, () => assert.deepEqual(sockets(), []));
  // The next companion replaces the stale owner.
  await rm(f.connection);
  const { summary } = await f.open();
  assert.equal((await summary("alpha")).status, "active");
});

test("A reused process ID does not keep a store locked", async (t) => {
  const dir = await temporary(t);
  const owner = { pid: process.pid, started: "Thu Jan  1 00:00:00 1970", token: "old" };
  await writeFile(join(dir, "owner.json"), JSON.stringify(owner));
  const release = claimStore(dir);
  assert.throws(() => claimStore(dir), { code: "STORE_OWNED" });
  release();
  assert.deepEqual(readdirSync(dir), ["t"]);
});
