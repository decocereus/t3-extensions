// End-to-end test of an external author's web-only extension workflow: zero enabled,
// scaffold/pack/install/enable via real CLI against the production companion, new view
// and command, scoped HTML + per-project storage without any native worker, update and
// rollback by reinstalling a prior package, uninstall, stale URL rejection, and zero
// writes to user state.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { inventory } from "../scripts/upstream-lib.mjs";
import { start } from "./server.mjs";

const source = fileURLToPath(new URL("../", import.meta.url));
const run = promisify(execFile);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha256 = /^[0-9a-f]{64}$/;

async function setup(t) {
  const prevTmp = process.env.TMPDIR;
  const prevStore = process.env.T3_EXTENSIONS_STORE;
  const dir = await realpath(await mkdtemp(join(tmpdir(), "t3w-")));
  const scratch = join(dir, "t");
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  const storeDir = join(dir, "store");
  const library = join(dir, "library");
  const workspace = join(dir, "author");
  const connection = join(repo, "Frontend", "studio-connect.json");
  await Promise.all([mkdir(scratch), mkdir(home), mkdir(workspace)]);
  process.env.TMPDIR = scratch;
  process.env.T3_EXTENSIONS_STORE = storeDir;

  let server;
  async function close() {
    if (!server) return;
    const active = server;
    server = null;
    if (!active.listening) return;
    const closed = once(active, "close");
    active.close();
    await closed;
  }
  t.after(async () => {
    try {
      await close();
    } finally {
      if (prevTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmp;
      if (prevStore === undefined) delete process.env.T3_EXTENSIONS_STORE;
      else process.env.T3_EXTENSIONS_STORE = prevStore;
      await rm(dir, { recursive: true, force: true });
    }
  });

  const ships = (path) => !/(?:\.test\.mjs|\/node_modules|\/\.DS_Store)$/.test(path);
  for (const name of ["host", "scripts", "integration", "packages/sdk", "package.json"])
    if (existsSync(join(source, name)))
      await cp(join(source, name), join(repo, name), { recursive: true, filter: ships });
  await mkdir(join(repo, "plugins"));
  await writeFile(join(repo, "plugins.json"), "[]\n");
  await mkdir(join(repo, "Frontend"));
  await writeFile(join(repo, "Frontend", "index.html"), "<!doctype html><title>Host</title>");

  async function cli(...args) {
    const { stdout } = await run(
      process.execPath,
      [join(repo, "scripts", "ext.mjs"), "--store", storeDir, ...args],
      {
        cwd: workspace,
        env: { ...process.env, HOME: home, T3_EXTENSIONS_STORE: storeDir },
        timeout: 60000,
      },
    );
    return stdout;
  }
  async function cliEnv(...args) {
    const { stdout } = await run(process.execPath, [join(repo, "scripts", "ext.mjs"), ...args], {
      cwd: workspace,
      env: { ...process.env, HOME: home, T3_EXTENSIONS_STORE: storeDir },
      timeout: 60000,
    });
    return stdout;
  }

  const hostSnapshot = () => inventory(repo, new Set(["Frontend/studio-connect.json"]));

  async function open() {
    server = start(library, connection, undefined, undefined, undefined, { storeDir, root: repo });
    if (!server.listening) await once(server, "listening");
    for (let i = 0; i < 200 && !existsSync(connection); i++) await delay(25);
    assert.ok(existsSync(connection), "Companion did not publish its connection file");
    const { url } = JSON.parse(await readFile(connection, "utf8"));
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{64}\/$/);
    const secret = url.split("/")[3];

    async function api(method, path, body) {
      const response = await fetch(url + path, {
        method,
        headers: body === undefined ? {} : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      const text = await response.text();
      const data = text ? JSON.parse(text) : null;
      if (!response.ok) {
        assert.equal(typeof data?.error, "string", `${method} ${path}: ${text}`);
        assert.equal(typeof data?.code, "string", `${method} ${path}: ${text}`);
        assert.ok(!text.includes(secret), "Error leaked control secret");
      }
      return { status: response.status, data };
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
    async function session(extensionId, viewId, projectId) {
      const desc = await ok("POST", "sessions", { extensionId, viewId, projectId }, 201);
      assert.match(desc.sid, uuid);
      assert.ok(desc.expiresAt > Date.now());
      assert.ok(!JSON.stringify(desc).includes(secret), "Session leaked control secret");
      return {
        ...desc,
        call: async (method, params) =>
          (await ok("POST", `sessions/${desc.sid}/rpc`, { method, params })).result,
      };
    }
    const summary = async (id) =>
      (await ok("GET", "extensions")).extensions.find((item) => item.id === id);

    return { url, secret, api, ok, denied, session, summary };
  }

  return {
    dir,
    scratch,
    home,
    repo,
    storeDir,
    library,
    workspace,
    connection,
    cli,
    cliEnv,
    hostSnapshot,
    open,
    close,
  };
}

const iframeFetch = (url, init = {}) =>
  fetch(url, {
    ...init,
    headers: { Origin: "null", ...init.headers },
    signal: AbortSignal.timeout(30000),
  });

async function expectRejected(url, init) {
  const response = await iframeFetch(url, init);
  await response.arrayBuffer();
  assert.ok([403, 404].includes(response.status), `Expected 403/404, got ${response.status}`);
}

async function assertNoWorkers(scratch) {
  const entries = await readdir(scratch);
  assert.deepEqual(
    entries.filter((name) => name.startsWith("t3e-")),
    [],
    "Web-only extension must not spawn a native worker socket directory",
  );
}

test("Web-only author lifecycle: zero enabled, init, pack/install/enable, view/command, scoped HTML + storage, update, rollback, uninstall", async (t) => {
  const f = await setup(t);
  const initialRepo = f.hostSnapshot();
  const companion = await f.open();
  const { ok, denied, session, summary } = companion;

  // 1. Zero enabled extensions and empty discovery via HTTP and CLI.
  const caps = await ok("GET", "capabilities");
  assert.equal(caps.protocol, 2);
  assert.equal(caps.hostVersion, "2.0.0");
  assert.deepEqual((await ok("GET", "extensions")).extensions, []);
  const initialProjects = await ok("GET", "projects");
  assert.equal(initialProjects.protocol, 2);
  assert.deepEqual(initialProjects.plugins, []);
  assert.deepEqual(initialProjects.extensions, []);
  assert.deepEqual(JSON.parse(await f.cliEnv("list", "--json")), []);
  assert.match(await f.cli("list"), /No extensions/i);

  const alpha = await ok("POST", "projects", { name: "Alpha" }, 201);
  const beta = await ok("POST", "projects", { name: "Beta" }, 201);

  const extId = "author.notes";
  const mainView = `${extId}.main`;
  const openCmd = `${extId}.open`;
  await denied(404, "POST", "sessions", {
    extensionId: extId,
    viewId: mainView,
    projectId: alpha.id,
  });
  await denied(404, "POST", "commands/execute", { command: openCmd, projectId: alpha.id });

  // 2. Scaffold a web-only extension with `ext init` when available.
  const extDir = join(f.workspace, "scratchpad");
  const help = await f.cli("--help");
  if (/\binit\b/.test(help)) {
    await f.cli("init", extDir, "--id", extId, "--name", "Scratchpad");
  } else {
    await mkdir(join(extDir, "web", "dist"), { recursive: true });
    await writeFile(
      join(extDir, "plugin.json"),
      JSON.stringify(
        {
          api: 2,
          id: extId,
          name: "Scratchpad",
          version: "0.1.0",
          engines: { t3Host: "^2.0.0" },
          trust: "web",
          web: { entry: "web/dist/index.html" },
          activationEvents: [`onView:${mainView}`],
          permissions: ["storage"],
          contributes: {
            views: [{ id: mainView, title: "Scratchpad" }],
            commands: [{ id: openCmd, title: "Open Scratchpad", view: mainView }],
          },
        },
        null,
        2,
      ) + "\n",
    );
    await writeFile(
      join(extDir, "web", "dist", "index.html"),
      '<!doctype html><title>Scratchpad</title><script src="./app.js" defer></script>',
    );
    await writeFile(join(extDir, "web", "dist", "app.js"), "console.log('v1');\n");
  }

  const v1Manifest = JSON.parse(await readFile(join(extDir, "plugin.json"), "utf8"));
  assert.equal(v1Manifest.id, extId);
  assert.equal(v1Manifest.trust, "web");
  assert.equal(v1Manifest.main, undefined);
  assert.equal(v1Manifest.web?.entry, "web/dist/index.html");
  assert.ok(v1Manifest.permissions.includes("storage"));

  // 3. Local pack, install (disabled by default), and enable without --allow-native.
  const pkgV1 = join(f.workspace, "notes-0.1.0.t3ext");
  await f.cli("pack", extDir, "--out", pkgV1);
  await f.cli("install", pkgV1);

  const installedV1 = await summary(extId);
  assert.equal(installedV1.version, v1Manifest.version);
  assert.equal(installedV1.trust, "web");
  assert.equal(installedV1.source, "installed");
  assert.match(installedV1.digest, sha256);
  assert.deepEqual([installedV1.enabled, installedV1.status], [false, "disabled"]);
  await denied(404, "POST", "sessions", {
    extensionId: extId,
    viewId: mainView,
    projectId: alpha.id,
  });

  await f.cli("enable", extId);
  const enabledV1 = await summary(extId);
  assert.deepEqual(
    [enabledV1.enabled, enabledV1.status, enabledV1.nativeApproved, enabledV1.mcpApproved],
    [true, "idle", false, false],
  );
  assert.deepEqual(
    JSON.parse(await f.cli("list", "--json")).map((e) => [e.id, e.version, e.enabled]),
    [[extId, v1Manifest.version, true]],
  );

  // 4. Discover and run the new view and command via HTTP and CLI.
  const projectsAfter = await ok("GET", "projects");
  assert.deepEqual(projectsAfter.plugins, [extId]);
  const discovered = projectsAfter.extensions.find((item) => item.id === extId);
  assert.deepEqual(
    discovered.contributes.views.map((v) => v.id),
    [mainView],
  );
  assert.deepEqual(
    discovered.contributes.commands.map((c) => [c.id, c.view]),
    [[openCmd, mainView]],
  );
  assert.deepEqual(
    await ok("POST", "commands/execute", { command: openCmd, projectId: alpha.id }),
    { result: { view: mainView } },
  );
  assert.deepEqual(JSON.parse(await f.cli("run", openCmd, "--project", alpha.id)), {
    view: mainView,
  });

  // 5. Open scoped HTML + sibling assets and use per-project storage without any worker.
  const s1Alpha = await session(extId, mainView, alpha.id);
  assert.deepEqual(s1Alpha.storage, {});

  const htmlRes = await iframeFetch(s1Alpha.entryUrl);
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get("content-type"), /^text\/html/);
  assert.equal(htmlRes.headers.get("access-control-allow-origin"), "*");
  assert.equal(htmlRes.headers.get("cache-control"), "no-store");
  assert.equal(htmlRes.headers.get("referrer-policy"), "no-referrer");
  assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
  const csp = htmlRes.headers.get("content-security-policy");
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /sandbox allow-scripts(?:;|$)/);
  const htmlV1 = await htmlRes.text();
  assert.match(htmlV1, /<title>Scratchpad<\/title>/);
  assert.ok(!(csp + htmlV1).includes(companion.secret));

  const jsUrlV1 = new URL("./app.js", s1Alpha.entryUrl);
  const jsRes = await iframeFetch(jsUrlV1);
  assert.equal(jsRes.status, 200);
  assert.match(jsRes.headers.get("content-type"), /^text\/javascript/);
  await jsRes.text();

  // Manifest traversal and null-origin control access are refused.
  await expectRejected(new URL("../plugin.json", s1Alpha.entryUrl));
  const nullControl = await iframeFetch(companion.url + "extensions");
  assert.equal(nullControl.status, 403);
  await nullControl.arrayBuffer();

  // Storage works without a worker and stays isolated per project inside the temp store.
  const alphaStorageFile = join(
    f.storeDir,
    "data",
    extId,
    initialProjects.libraryId,
    alpha.id,
    "storage.json",
  );
  assert.equal(await s1Alpha.call("storage.set", { key: "note", value: "alpha-v1" }), null);
  assert.equal(await s1Alpha.call("storage.get", { key: "note" }), "alpha-v1");
  assert.equal(existsSync(alphaStorageFile), true);
  const s1AlphaReload = await session(extId, mainView, alpha.id);
  assert.deepEqual(s1AlphaReload.storage, { note: "alpha-v1" });

  const s1Beta = await session(extId, mainView, beta.id);
  assert.deepEqual(s1Beta.storage, {});
  assert.equal(await s1Beta.call("storage.get", { key: "note" }), null);
  assert.equal(await s1Beta.call("storage.set", { key: "note", value: "beta-v1" }), null);
  assert.equal(await s1Beta.call("storage.set", { key: "note", value: null }), null);
  assert.equal(await s1Beta.call("storage.get", { key: "note" }), null);
  assert.equal(await s1Alpha.call("storage.get", { key: "note" }), "alpha-v1");

  // Native worker RPC is denied on a web-only extension, and no worker sockets exist.
  await denied(403, "POST", `sessions/${s1Alpha.sid}/rpc`, {
    method: "rpc",
    params: { method: "GET", route: "state" },
  });
  assert.equal((await summary(extId)).status, "idle");
  await assertNoWorkers(f.scratch);

  // 6. Update to 0.2.0 with an additional view/command, then switch to it.
  const boardView = `${extId}.board`;
  const boardCmd = `${extId}.board-open`;
  const v2Manifest = {
    ...v1Manifest,
    version: "0.2.0",
    activationEvents: [...v1Manifest.activationEvents, `onView:${boardView}`],
    contributes: {
      views: [...v1Manifest.contributes.views, { id: boardView, title: "Board" }],
      commands: [
        ...v1Manifest.contributes.commands,
        { id: boardCmd, title: "Open Board", view: boardView },
      ],
    },
  };
  await writeFile(join(extDir, "plugin.json"), JSON.stringify(v2Manifest, null, 2) + "\n");
  await writeFile(
    join(extDir, "web", "dist", "index.html"),
    htmlV1.replace("<title>Scratchpad</title>", "<title>Scratchpad v2</title>"),
  );
  const pkgV2 = join(f.workspace, "notes-0.2.0.t3ext");
  await f.cli("pack", extDir, "--out", pkgV2);

  // Installing while 0.1.0 is enabled stages 0.2.0 as candidate without disrupting v1.
  await f.cli("install", pkgV2);
  const stagedV2 = await summary(extId);
  assert.equal(stagedV2.version, v1Manifest.version);
  assert.equal(stagedV2.enabled, true);
  assert.equal(stagedV2.candidate?.version, "0.2.0");
  const stillOpen = await iframeFetch(s1Alpha.entryUrl);
  assert.equal(stillOpen.status, 200);
  await stillOpen.arrayBuffer();

  // Enabling switches to 0.2.0, revoking v1 sessions and exposing the new view/command.
  await f.cli("enable", extId);
  const enabledV2 = await summary(extId);
  assert.equal(enabledV2.version, "0.2.0");
  assert.notEqual(enabledV2.digest, installedV1.digest);
  assert.equal(enabledV2.candidate, undefined);
  assert.equal(enabledV2.status, "idle");
  await expectRejected(s1Alpha.entryUrl);
  await expectRejected(jsUrlV1);
  await denied(404, "POST", `sessions/${s1Alpha.sid}/rpc`, {
    method: "storage.get",
    params: { key: "note" },
  });

  assert.deepEqual(JSON.parse(await f.cli("run", boardCmd, "--project", alpha.id)), {
    view: boardView,
  });
  const s2Alpha = await session(extId, boardView, alpha.id);
  const s2HtmlRes = await iframeFetch(s2Alpha.entryUrl);
  assert.equal(s2HtmlRes.status, 200);
  assert.match(await s2HtmlRes.text(), /<title>Scratchpad v2<\/title>/);
  assert.deepEqual(s2Alpha.storage, { note: "alpha-v1" });
  assert.equal(await s2Alpha.call("storage.set", { key: "note", value: "alpha-v2" }), null);
  await assertNoWorkers(f.scratch);

  // 7. Rollback by reinstalling the prior 0.1.0 package and enabling it.
  await f.cli("install", pkgV1);
  const stagedRollback = await summary(extId);
  assert.equal(stagedRollback.version, "0.2.0");
  assert.equal(stagedRollback.candidate?.version, v1Manifest.version);

  await f.cli("enable", extId);
  const rolledBack = await summary(extId);
  assert.equal(rolledBack.version, v1Manifest.version);
  assert.equal(rolledBack.digest, installedV1.digest);
  assert.equal(rolledBack.candidate, undefined);
  assert.equal(existsSync(join(f.storeDir, "installed", extId, "0.2.0")), false);

  // v2 session and v2-only view/command are gone; v1 HTML and stored data remain.
  await expectRejected(s2Alpha.entryUrl);
  await denied(404, "POST", "commands/execute", { command: boardCmd, projectId: alpha.id });
  await denied(404, "POST", "sessions", {
    extensionId: extId,
    viewId: boardView,
    projectId: alpha.id,
  });
  const sBack = await session(extId, mainView, alpha.id);
  const jsUrlBack = new URL("./app.js", sBack.entryUrl);
  const sBackHtmlRes = await iframeFetch(sBack.entryUrl);
  assert.equal(sBackHtmlRes.status, 200);
  assert.match(await sBackHtmlRes.text(), /<title>Scratchpad<\/title>/);
  assert.deepEqual(sBack.storage, { note: "alpha-v2" });
  assert.equal(await sBack.call("storage.get", { key: "note" }), "alpha-v2");
  await assertNoWorkers(f.scratch);

  // 8. Uninstall while view is open; stale URLs, RPC, renew, and commands are rejected.
  await f.cli("uninstall", extId);
  assert.deepEqual((await ok("GET", "extensions")).extensions, []);
  assert.deepEqual(JSON.parse(await f.cli("list", "--json")), []);
  assert.deepEqual((await ok("GET", "projects")).plugins, []);
  assert.equal(existsSync(join(f.storeDir, "installed", extId)), false);
  assert.equal(existsSync(join(f.storeDir, "receipts", extId)), false);
  assert.equal(existsSync(alphaStorageFile), true);

  await expectRejected(sBack.entryUrl);
  await expectRejected(jsUrlBack);
  await denied(404, "POST", `sessions/${sBack.sid}/rpc`, {
    method: "storage.get",
    params: { key: "note" },
  });
  await denied(404, "POST", `sessions/${sBack.sid}/renew`, {});
  await denied(404, "POST", "sessions", {
    extensionId: extId,
    viewId: mainView,
    projectId: alpha.id,
  });
  await denied(404, "POST", "commands/execute", { command: openCmd, projectId: alpha.id });

  // 9. No user state written, no worker sockets created, repo untouched, clean shutdown.
  assert.deepEqual(await readdir(f.home), []);
  await assertNoWorkers(f.scratch);
  assert.deepEqual(f.hostSnapshot(), initialRepo);

  await f.close();
  assert.equal(existsSync(f.connection), false);
  assert.equal(existsSync(join(f.storeDir, "connection.json")), false);
  assert.equal(existsSync(join(f.storeDir, "owner.json")), false);
});
