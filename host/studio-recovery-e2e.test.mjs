// End-to-end recovery tests for the real built-in Studio server across production worker
// shutdown and restart. Uses a temp repo (with fixture web/dist/index.html), temp store,
// temp projects, isolated HOME and a fake `sume` executable on PATH. No real provider or credentials.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { start } from "./server.mjs";

const sourceRepo = fileURLToPath(new URL("../", import.meta.url));
const shellQuote = (value) => "'" + value.replace(/'/g, "'\\''") + "'";
const isProdFile = (path) => !/(?:\.test\.mjs|\/node_modules|\/\.DS_Store)$/.test(path);

function nextPatchVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
  assert.ok(match, `Unexpected built-in Studio version: ${version}`);
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

async function copyBuiltInStudio(fromDir, toDir, version) {
  for (const part of ["plugin.json", "server", "shared"])
    await cp(join(fromDir, part), join(toDir, part), { recursive: true, filter: isProdFile });
  // Always supply a fixture HTML entry so the test works on a clean checkout without web/dist.
  await mkdir(join(toDir, "web", "dist"), { recursive: true });
  await writeFile(join(toDir, "web", "dist", "index.html"), "<!doctype html><title>Studio</title>");
  if (version) {
    const manifest = JSON.parse(await readFile(join(toDir, "plugin.json"), "utf8"));
    manifest.version = version;
    await writeFile(join(toDir, "plugin.json"), JSON.stringify(manifest, null, 2) + "\n");
  }
}

async function createFakeSume(t, dir, binDir, sampleVideo) {
  const calls = [];
  const waiters = [];
  const gates = [];

  const control = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const call = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const gate = Promise.withResolvers();
    const record = { ...call, release: gate.resolve };
    calls.push(record);
    gates.push(gate);
    waiters.shift()?.(record);
    const reply = await gate.promise;
    if (!res.destroyed)
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(reply));
  });
  control.listen(0, "127.0.0.1");
  await once(control, "listening");
  t.after(async () => {
    for (const gate of gates) gate.resolve({ ok: false, error: "teardown" });
    const closed = once(control, "close");
    control.close();
    control.closeAllConnections();
    await closed;
  });

  const controlUrl = `http://127.0.0.1:${control.address().port}/call`;
  const scriptPath = join(dir, "fake-sume.mjs");
  await writeFile(
    scriptPath,
    `import { copyFileSync } from "node:fs";
import { join } from "node:path";
process.on("SIGTERM", () => process.exit(143));
process.on("SIGINT", () => process.exit(130));
const args = process.argv.slice(2);
const response = await fetch(${JSON.stringify(controlUrl)}, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ args, home: process.env.HOME ?? null, pid: process.pid }),
});
const reply = await response.json();
if (!reply.ok) {
  process.stderr.write((reply.error || "fake sume failed") + "\\n");
  process.exit(reply.code ?? 1);
}
if (reply.writeVideo) {
  const index = args.indexOf("-o");
  if (index === -1 || !args[index + 1]) {
    process.stderr.write("missing -o directory\\n");
    process.exit(2);
  }
  copyFileSync(${JSON.stringify(sampleVideo)}, join(args[index + 1], "clip.mp4"));
}
process.stdout.write(JSON.stringify(reply.json ?? {}) + "\\n");
`,
  );

  await mkdir(binDir, { recursive: true });
  const executable = join(binDir, "sume");
  await writeFile(
    executable,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(scriptPath)} "$@"\n`,
    { mode: 0o755 },
  );
  await chmod(executable, 0o755);

  let consumed = 0;
  async function nextCall(timeoutMs = 15000) {
    if (consumed < calls.length) return calls[consumed++];
    let timer;
    let waiter;
    try {
      const record = await Promise.race([
        new Promise((resolve) => {
          waiter = resolve;
          waiters.push(resolve);
        }),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(Error("Timed out waiting for fake sume call.")),
            timeoutMs,
          );
        }),
      ]);
      consumed++;
      return record;
    } finally {
      clearTimeout(timer);
      const index = waiters.indexOf(waiter);
      if (index !== -1) waiters.splice(index, 1);
    }
  }

  return { calls, nextCall };
}

async function setupFixture(t) {
  // Short prefix: macOS Unix domain sockets have a 104-byte path limit.
  const dir = await realpath(await mkdtemp(join(tmpdir(), "t3s-")));
  const scratch = join(dir, "t");
  const repo = join(dir, "repo");
  const storeDir = join(dir, "store");
  const library = join(dir, "library");
  const home = join(dir, "home");
  const binDir = join(dir, "bin");
  const connection = join(dir, "connection.json");
  const sampleVideo = join(dir, "sample.mp4");

  await mkdir(scratch, { recursive: true });
  await mkdir(library, { recursive: true });
  await mkdir(home, { recursive: true });
  await copyBuiltInStudio(join(sourceRepo, "plugins", "studio"), join(repo, "plugins", "studio"));
  await writeFile(join(repo, "plugins.json"), '["studio"]\n');
  const builtInVersion = JSON.parse(
    await readFile(join(repo, "plugins", "studio", "plugin.json"), "utf8"),
  ).version;
  const upgradeVersion = nextPatchVersion(builtInVersion);

  execFileSync("ffmpeg", [
    "-nostdin",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=blue:s=160x90:d=0.3:r=15",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    sampleVideo,
  ]);

  const sume = await createFakeSume(t, dir, binDir, sampleVideo);

  const envKeys = ["HOME", "PATH", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"];
  const previousEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.PATH = binDir + delimiter + (previousEnv.PATH ?? "");
  process.env.TMPDIR = scratch;
  process.env.XDG_CONFIG_HOME = join(home, ".config");
  process.env.XDG_CACHE_HOME = join(home, ".cache");
  process.env.XDG_DATA_HOME = join(home, ".local", "share");

  let server;
  async function close() {
    if (!server) return;
    const active = server;
    server = undefined;
    const closed = once(active, "close");
    active.close();
    active.closeAllConnections();
    await closed;
  }

  t.after(async () => {
    try {
      await close();
    } finally {
      for (const key of envKeys) {
        if (previousEnv[key] === undefined) delete process.env[key];
        else process.env[key] = previousEnv[key];
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  async function open() {
    server = start(library, connection, undefined, ["studio"], undefined, { storeDir, root: repo });
    if (!server.listening) await once(server, "listening");
    await t.waitFor(() => assert.ok(existsSync(connection)), { timeout: 15000 });
    const { url } = JSON.parse(await readFile(connection, "utf8"));

    async function api(method, path, body) {
      const response = await fetch(url + path, {
        method,
        headers: body === undefined ? {} : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      const text = await response.text();
      return { status: response.status, data: text ? JSON.parse(text) : null };
    }
    async function ok(method, path, body, status = 200) {
      const result = await api(method, path, body);
      assert.equal(result.status, status, `${method} ${path}: ${JSON.stringify(result.data)}`);
      return result.data;
    }
    async function denied(status, method, path, body) {
      const result = await api(method, path, body);
      assert.equal(result.status, status, `${method} ${path}: ${JSON.stringify(result.data)}`);
      return result.data;
    }
    async function studioSession(projectId) {
      const value = await ok(
        "POST",
        "sessions",
        { extensionId: "studio", viewId: "studio.main", projectId },
        201,
      );
      return {
        ...value,
        rpc: async (method, route, data) =>
          (
            await ok("POST", `sessions/${value.sid}/rpc`, {
              method: "rpc",
              params: { method, route, data },
            })
          ).result,
      };
    }
    const summary = async () =>
      (await ok("GET", "extensions")).extensions.find((item) => item.id === "studio");
    return { api, ok, denied, studioSession, summary };
  }

  async function stageUpgrade(version) {
    const upgradeDir = join(dir, `studio-upgrade-${version}`);
    await copyBuiltInStudio(join(sourceRepo, "plugins", "studio"), upgradeDir, version);
    return upgradeDir;
  }

  async function assertSocketsClean() {
    assert.equal(existsSync(connection), false);
    const leftover = (await readdir(scratch)).filter((name) => name.startsWith("t3e-"));
    assert.deepEqual(leftover, []);
  }

  return {
    dir,
    home,
    sume,
    open,
    close,
    stageUpgrade,
    assertSocketsClean,
    builtInVersion,
    upgradeVersion,
  };
}

test("Built-in Studio resumes a saved waiting job once across restart, blocks lifecycle changes, completes without resubmitting, and interrupts ambiguous submitting", async (t) => {
  const f = await setupFixture(t);

  // Boot 1: start real built-in Studio worker, create two non-default unopened projects, stage an upgrade, then shut down.
  const first = await f.open();
  const initialStudio = await first.summary();
  assert.deepEqual(
    [initialStudio.source, initialStudio.version, initialStudio.enabled, initialStudio.status],
    ["builtin", f.builtInVersion, true, "active"],
  );
  const waitingProject = await first.ok("POST", "projects", { name: "Waiting Work" }, 201);
  const submittingProject = await first.ok("POST", "projects", { name: "Ambiguous Work" }, 201);
  const upgradeDir = await f.stageUpgrade(f.upgradeVersion);
  const candidate = await first.ok(
    "POST",
    "extensions/install",
    { source: "directory", path: upgradeDir },
    201,
  );
  assert.equal(candidate.version, f.upgradeVersion);
  await f.close();
  await f.assertSocketsClean();

  // Seed persisted jobs in both unopened non-default projects before restart.
  const waitingKey = randomUUID();
  const submittingKey = randomUUID();
  await writeFile(
    join(waitingProject.path, "job.json"),
    JSON.stringify({
      key: waitingKey,
      id: "job_recover0001",
      name: "resumed.mp4",
      status: "waiting",
    }),
  );
  await writeFile(
    join(submittingProject.path, "job.json"),
    JSON.stringify({ key: submittingKey, name: "ambiguous.mp4", status: "submitting" }),
  );

  // Boot 2 (restart): neither project is opened by any client; startup recovery handles both.
  const second = await f.open();
  const waitCall = await f.sume.nextCall();
  assert.equal(f.sume.calls.length, 1);
  assert.deepEqual(waitCall.args.slice(0, 3), ["jobs", "wait", "job_recover0001"]);
  assert.equal(waitCall.home, f.home);
  assert.equal(
    f.sume.calls.filter((call) => call.args[0] === "run" || call.args.includes("--no-wait")).length,
    0,
  );

  // While the resumed waiting job is working, health reports processing and lifecycle changes are blocked.
  assert.equal((await second.ok("GET", "health")).processing, true);
  assert.equal(
    (await second.denied(409, "POST", "extensions/studio/disable", {})).code,
    "EXTENSION_BUSY",
  );
  assert.equal(
    (
      await second.denied(409, "POST", "extensions/studio/enable", {
        allowNative: true,
        digest: candidate.digest,
      })
    ).code,
    "EXTENSION_BUSY",
  );
  assert.equal(
    (await second.denied(409, "POST", "extensions/studio/reload", {})).code,
    "EXTENSION_BUSY",
  );

  // Opening a session on the waiting project must not launch a duplicate resume.
  const waitingView = await second.studioSession(waitingProject.id);
  const waitingState = await waitingView.rpc("GET", "state/" + waitingView.sid);
  assert.equal(waitingState.job.status, "waiting");
  assert.equal(waitingState.job.id, "job_recover0001");
  assert.equal(f.sume.calls.length, 1);

  // The ambiguous submitting job in the other unopened project was already converted to interrupted without calling sume.
  const interruptedDisk = JSON.parse(
    await readFile(join(submittingProject.path, "job.json"), "utf8"),
  );
  assert.equal(interruptedDisk.status, "interrupted");
  assert.equal(interruptedDisk.key, submittingKey);
  assert.equal(interruptedDisk.id, undefined);
  assert.match(interruptedDisk.error, /No receipt saved/);

  // Release the deterministic fake sume gate so the resumed waiting job finishes cleanly.
  waitCall.release({ ok: true, writeVideo: true });
  await t.waitFor(
    async () => {
      const state = await waitingView.rpc("GET", "state/" + waitingView.sid);
      assert.equal(state.job.status, "complete");
      assert.ok(state.assets.some((asset) => asset.id === waitingKey));
    },
    { timeout: 15000 },
  );
  assert.equal(existsSync(join(waitingProject.path, `receipt-${waitingKey}.json`)), true);
  assert.equal(f.sume.calls.length, 1);

  // Even after the waiting job finishes, the interrupted ambiguous job still blocks lifecycle transitions across restart.
  await f.close();
  await f.assertSocketsClean();

  // Boot 3 (restart): no new sume calls; completed job stays complete; interrupted job still blocks disable/upgrade/reload.
  const third = await f.open();
  assert.equal(f.sume.calls.length, 1);
  assert.equal((await third.ok("GET", "health")).processing, false);
  assert.equal((await third.summary()).pendingJobs, 1);
  const completedView = await third.studioSession(waitingProject.id);
  const completedState = await completedView.rpc("GET", "state/" + completedView.sid);
  assert.equal(completedState.job.status, "complete");
  assert.ok(completedState.assets.some((asset) => asset.id === waitingKey));

  assert.equal(
    (await third.denied(409, "POST", "extensions/studio/disable", { drain: true })).code,
    "EXTENSION_BUSY",
  );
  assert.equal(
    (
      await third.denied(409, "POST", "extensions/studio/enable", {
        allowNative: true,
        digest: candidate.digest,
      })
    ).code,
    "EXTENSION_BUSY",
  );
  assert.equal(
    (await third.denied(409, "POST", "extensions/studio/reload", {})).code,
    "EXTENSION_BUSY",
  );

  // Archiving the interrupted receipt unblocks upgrading and disabling.
  const submittingView = await third.studioSession(submittingProject.id);
  assert.equal(
    (await submittingView.rpc("GET", "state/" + submittingView.sid)).job.status,
    "interrupted",
  );
  await submittingView.rpc("POST", "archive", { key: submittingKey });
  const upgraded = await third.ok("POST", "extensions/studio/enable", {
    allowNative: true,
    digest: candidate.digest,
  });
  assert.deepEqual([upgraded.version, upgraded.enabled], [f.upgradeVersion, true]);
  const disabled = await third.ok("POST", "extensions/studio/disable", {});
  assert.deepEqual([disabled.enabled, disabled.status], [false, "disabled"]);
  assert.equal(f.sume.calls.length, 1);
});

test("A resumed waiting job that fails ends in a controlled interruption with no resubmission and stays blocked across restart", async (t) => {
  const f = await setupFixture(t);

  const first = await f.open();
  const project = await first.ok("POST", "projects", { name: "Failing Wait" }, 201);
  await f.close();
  await f.assertSocketsClean();

  const jobKey = randomUUID();
  await writeFile(
    join(project.path, "job.json"),
    JSON.stringify({ key: jobKey, id: "job_fail00001", name: "failing.mp4", status: "waiting" }),
  );

  const second = await f.open();
  const waitCall = await f.sume.nextCall();
  assert.equal(f.sume.calls.length, 1);
  assert.deepEqual(waitCall.args.slice(0, 3), ["jobs", "wait", "job_fail00001"]);
  assert.equal(
    (await second.denied(409, "POST", "extensions/studio/disable", {})).code,
    "EXTENSION_BUSY",
  );

  waitCall.release({ ok: false, error: "provider offline" });
  await t.waitFor(
    async () => {
      const saved = JSON.parse(await readFile(join(project.path, "job.json"), "utf8"));
      assert.equal(saved.status, "interrupted");
      assert.equal(saved.id, "job_fail00001");
      assert.equal(saved.error, "provider offline");
    },
    { timeout: 15000 },
  );
  assert.equal(f.sume.calls.length, 1);
  assert.equal(
    f.sume.calls.filter((call) => call.args[0] === "run" || call.args.includes("--no-wait")).length,
    0,
  );

  // Restarting does not resubmit or re-wait on the interrupted job, and still blocks disabling until archived.
  await f.close();
  await f.assertSocketsClean();
  const third = await f.open();
  assert.equal(f.sume.calls.length, 1);
  assert.equal(
    (await third.denied(409, "POST", "extensions/studio/disable", { drain: true })).code,
    "EXTENSION_BUSY",
  );
  const view = await third.studioSession(project.id);
  await view.rpc("POST", "archive", { key: jobKey });
  const disabled = await third.ok("POST", "extensions/studio/disable", {});
  assert.deepEqual([disabled.enabled, disabled.status], [false, "disabled"]);
  assert.equal(f.sume.calls.length, 1);
});
