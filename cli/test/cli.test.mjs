import assert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHTTP from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import test from "node:test";
import { sha256File } from "../src/archive.mjs";
import {
  runAdd,
  runDown,
  runInfo,
  runInstall,
  runList,
  runRemove,
  runReset,
  runServe,
  runStatus,
  runUp,
  runUse,
} from "../src/commands.mjs";

function tempDir(t) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3ext-test-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function packTarGz(sourceDir, outFile) {
  const res = NodeChildProcess.spawnSync("tar", ["-czf", outFile, "-C", sourceDir, "."], {
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  return sha256File(outFile);
}

async function startFixtureServer(t, routes) {
  const server = NodeHTTP.createServer((req, res) => {
    const handler = routes[req.url ?? "/"];
    if (!handler) {
      res.writeHead(404).end("not found");
      return;
    }
    handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const addr = server.address();
  return `http://127.0.0.1:${addr.port}`;
}

test("list, search, info, use (registry + direct URL + local dir), status, and reset", async (t) => {
  const dir = tempDir(t);
  const home = NodePath.join(dir, "home");

  const distDir = NodePath.join(dir, "frontend-src", "dist");
  NodeFS.mkdirSync(NodePath.join(distDir, "assets"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(distDir, "index.html"), "<!doctype html><h1>Profiles</h1>");
  NodeFS.writeFileSync(NodePath.join(distDir, "assets/app.js"), "console.log('profiles');");
  const bundleFile = NodePath.join(dir, "profiles.tar.gz");
  const bundleHash = packTarGz(NodePath.join(dir, "frontend-src"), bundleFile);

  let baseUrl = "";
  baseUrl = await startFixtureServer(t, {
    "/registry.json": (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          schemaVersion: 1,
          listings: [
            {
              slug: "demo/profiles",
              kind: "frontend",
              name: "Profiles",
              tagline: "Profile switcher for T3 Code",
              description: "Adds workspace profiles to T3 Code.",
              trust: "frontend",
              repo: "https://github.com/example/profiles",
              t3Versions: ["0.1.17-nightly.20261215.6253"],
              tags: ["profiles", "workspace"],
              author: { name: "Demo", handle: "@demo" },
              install: {
                type: "url",
                url: `${baseUrl}/profiles.tar.gz`,
                sha256: bundleHash,
              },
            },
          ],
        }),
      );
    },
    "/profiles.tar.gz": (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/gzip" });
      res.end(NodeFS.readFileSync(bundleFile));
    },
  });

  const env = { ...process.env, T3EXT_HOME: home, T3EXT_REGISTRY_URL: `${baseUrl}/registry.json` };
  const lines = [];
  const out = (line) => lines.push(line);

  const items = await runList({ env, out });
  assert.equal(items.length, 1);
  assert.equal(items[0].slug, "demo/profiles");

  const info = await runInfo({ slug: "demo/profiles", env, out });
  assert.equal(info.name, "Profiles");

  // Install from registry slug
  const active = await runUse({ target: "demo/profiles", env, out, warn: () => {} });
  assert.equal(active.slug, "demo/profiles");
  assert.equal(
    NodeFS.readFileSync(NodePath.join(home, "active/index.html"), "utf8"),
    "<!doctype html><h1>Profiles</h1>",
  );
  assert.equal(
    NodeFS.readFileSync(NodePath.join(home, "active/assets/app.js"), "utf8"),
    "console.log('profiles');",
  );

  const page = "https://t3extensions.com/demo/profiles/?ref=directory#preview";
  assert.equal((await runInfo({ env, slug: page, out })).slug, "demo/profiles");
  assert.equal((await runInstall({ env, target: page, out })).sha256, bundleHash);
  assert.equal((await runUse({ env, target: page, out })).slug, "demo/profiles");
  await assert.rejects(runAdd({ env, target: page, out }), /standalone frontend/);
  await assert.rejects(
    runInstall({ env, target: page, sha256: "a".repeat(64), out }),
    /SHA-256 mismatch/,
  );

  // Reject bad SHA-256 on bring-your-own URL
  await assert.rejects(
    runUse({ target: `${baseUrl}/profiles.tar.gz`, sha256: "0".repeat(64), env, out }),
    /SHA-256 mismatch/,
  );

  // Install directly from a user-supplied URL
  const direct = await runUse({
    target: `${baseUrl}/profiles.tar.gz`,
    sha256: bundleHash,
    env,
    out,
  });
  assert.equal(direct.sha256, bundleHash);

  // Install directly from a local build directory
  const localDir = NodePath.join(dir, "local-dist");
  NodeFS.mkdirSync(localDir);
  NodeFS.writeFileSync(NodePath.join(localDir, "index.html"), "<!doctype html><h1>Local</h1>");
  const localActive = await runUse({ target: localDir, env, out });
  assert.equal(localActive.slug, "local/local-dist");
  assert.equal(
    NodeFS.readFileSync(NodePath.join(home, "active/index.html"), "utf8"),
    "<!doctype html><h1>Local</h1>",
  );

  const status = runStatus({ env, out });
  assert.equal(status.active.slug, "local/local-dist");

  runReset({ env, out });
  assert.equal(NodeFS.existsSync(NodePath.join(home, "active")), false);
  assert.equal(runStatus({ env, out }).active, null);
});

test("add and remove .t3ext extension packages", async (t) => {
  const dir = tempDir(t);
  const home = NodePath.join(dir, "home");

  const extSrc = NodePath.join(dir, "notes-ext");
  NodeFS.mkdirSync(NodePath.join(extSrc, "web/dist"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(extSrc, "plugin.json"),
    JSON.stringify({
      api: 2,
      id: "demo.notes",
      name: "Demo Notes",
      version: "1.0.0",
      trust: "web",
      permissions: ["storage"],
    }),
  );
  NodeFS.writeFileSync(NodePath.join(extSrc, "web/dist/index.html"), "<!doctype html>Notes");
  const extArchive = NodePath.join(dir, "demo.notes.t3ext");
  const hash = packTarGz(extSrc, extArchive);

  const env = { ...process.env, T3EXT_HOME: home };
  const added = await runAdd({ target: extArchive, sha256: hash, env, out: () => {} });
  assert.equal(added.id, "demo.notes");
  assert.equal(added.version, "1.0.0");
  assert.equal(NodeFS.existsSync(NodePath.join(added.path, "plugin.json")), true);

  const removed = runRemove({ id: "demo.notes", env, out: () => {} });
  assert.equal(removed.id, "demo.notes");
  assert.equal(NodeFS.existsSync(added.path), false);
});

test("serve speaks T3 Code signed t3code-frontend-v1 ML-DSA-44 protocol", async (t) => {
  const dir = tempDir(t);
  const home = NodePath.join(dir, "home");
  const localDir = NodePath.join(dir, "dist");
  NodeFS.mkdirSync(localDir);
  NodeFS.writeFileSync(NodePath.join(localDir, "index.html"), "<!doctype html><h1>Signed</h1>");

  const env = { ...process.env, T3EXT_HOME: home };
  await runUse({ target: localDir, env, out: () => {} });

  const { server, url } = await runServe({ port: 0, env, out: () => {} });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const port = new URL(url).port;
  const nonce = NodeCrypto.randomBytes(16).toString("hex");
  const watchRes = await fetch(`http://127.0.0.1:${port}/@t3code/desktop-frontend`, {
    headers: { "x-t3code-desktop-frontend": nonce },
  });
  assert.equal(watchRes.status, 200);
  const instance = watchRes.headers.get("x-t3code-desktop-frontend");
  const keyB64 = watchRes.headers.get("x-t3code-frontend-key");
  const sigB64 = watchRes.headers.get("x-t3code-frontend-proof");
  assert.ok(instance && keyB64 && sigB64);

  const pubKey = NodeCrypto.createPublicKey({
    key: Buffer.from(keyB64, "base64url"),
    format: "der",
    type: "spki",
  });
  assert.equal(pubKey.asymmetricKeyType, "ml-dsa-44");
  const validWatch = NodeCrypto.verify(
    null,
    Buffer.from(JSON.stringify(["t3code-frontend-v1", nonce, instance, null, null, null, null])),
    pubKey,
    Buffer.from(sigB64, "base64url"),
  );
  assert.equal(validWatch, true);
  await watchRes.body?.cancel();

  const pageNonce = NodeCrypto.randomBytes(16).toString("hex");
  const pageRes = await fetch(`http://127.0.0.1:${port}/`, {
    headers: { "x-t3code-desktop-frontend": pageNonce },
  });
  assert.equal(pageRes.status, 200);
  const body = Buffer.from(await pageRes.arrayBuffer());
  assert.equal(body.toString("utf8"), "<!doctype html><h1>Signed</h1>");
  const pageProof = NodeCrypto.verify(
    null,
    Buffer.from(
      JSON.stringify([
        "t3code-frontend-v1",
        pageNonce,
        instance,
        "/",
        200,
        "text/html; charset=utf-8",
        NodeCrypto.createHash("sha256").update(body).digest("hex"),
      ]),
    ),
    pubKey,
    Buffer.from(pageRes.headers.get("x-t3code-frontend-proof"), "base64url"),
  );
  assert.equal(pageProof, true);

  // Reject requests without T3's challenge header
  const rejected = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(rejected.status, 403);
});

test("install accepts only directory links or slugs and explains non-downloadable examples", async (t) => {
  const home = tempDir(t);
  const file = NodePath.join(home, "index.json");
  NodeFS.writeFileSync(
    file,
    JSON.stringify({
      listings: [
        {
          slug: "demo/source",
          kind: "frontend",
          install: { type: "source" },
          repo: "https://example.com/source",
        },
        { slug: "demo/bundled", kind: "extension", install: { type: "bundled" } },
      ],
    }),
  );
  const env = { T3EXT_HOME: home, T3EXT_REGISTRY_URL: file };
  for (const target of [
    "https://unrelated.test/demo/source",
    "https://t3extensions.com/demo/source/more",
    "http://t3extensions.com/demo/source",
    "https://t3extensions.com/submit",
    "https://example.com@t3extensions.com/demo/source",
  ]) {
    await assert.rejects(runInstall({ target, env }), /listing link/);
  }
  await assert.rejects(runInstall({ target: "demo/source", env }), /Source build only/);
  await assert.rejects(runInstall({ target: "demo/bundled", env }), /Bundled with/);
  assert.deepEqual(NodeFS.readdirSync(home), ["index.json"]);
});

test("up starts a background signed server, stays idempotent, and down stops it", async (t) => {
  const dir = tempDir(t);
  const home = NodePath.join(dir, "home");
  const localDir = NodePath.join(dir, "dist");
  NodeFS.mkdirSync(localDir);
  NodeFS.writeFileSync(NodePath.join(localDir, "index.html"), "<!doctype html><h1>Up</h1>");

  const env = { ...process.env, T3EXT_HOME: home };
  await runUse({ target: localDir, env, out: () => {} });

  const started = await runUp({ port: 0, env, out: () => {} });
  t.after(() => runDown({ env, out: () => {} }));

  assert.equal(started.alreadyRunning, false);
  assert.match(started.url, /^http:\/\/t3extensions\.localhost:\d+$/);
  assert.match(started.fingerprint, /^[0-9a-f]{4}(?: [0-9a-f]{4}){5}$/);

  const second = await runUp({ port: started.port, env, out: () => {} });
  assert.equal(second.alreadyRunning, true);
  assert.equal(second.pid, started.pid);

  const status = runStatus({ env, out: () => {} });
  assert.equal(status.server.running, true);
  assert.equal(status.server.url, started.url);

  const stopped = runDown({ env, out: () => {} });
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.pid, started.pid);
  assert.equal(runStatus({ env, out: () => {} }).server.running, false);
});
