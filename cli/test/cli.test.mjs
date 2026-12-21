import assert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHTTP from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import test from "node:test";
import { sha256File } from "../src/archive.mjs";
import {
  runInfo,
  runInstall,
  runList,
  runReset,
  runStatus,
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

test("list, info, install (including llms.txt URL), use (direct URL + local dir), status, and reset", async (t) => {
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
  const out = () => {};

  const items = await runList({ env, out });
  assert.equal(items.length, 1);
  assert.equal(items[0].slug, "demo/profiles");

  const info = await runInfo({ slug: "demo/profiles", env, out });
  assert.equal(info.name, "Profiles");

  // Install via t3extensions.com llms.txt URL
  const active = await runInstall({
    target: "https://t3extensions.com/demo/profiles/llms.txt",
    env,
    out,
    warn: () => {},
  });
  assert.equal(active.slug, "demo/profiles");
  assert.equal(
    NodeFS.readFileSync(NodePath.join(home, "active/index.html"), "utf8"),
    "<!doctype html><h1>Profiles</h1>",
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

  assert.equal(runStatus({ env, out }).active.slug, "local/local-dist");

  runReset({ env, out });
  assert.equal(NodeFS.existsSync(NodePath.join(home, "active")), false);
  assert.equal(runStatus({ env, out }).active, null);
});

test("install rejects spoofed URLs and points external llms listings to their guide", async (t) => {
  const home = tempDir(t);
  const file = NodePath.join(home, "index.json");
  NodeFS.writeFileSync(
    file,
    JSON.stringify({
      listings: [
        {
          slug: "demo/classic",
          kind: "frontend",
          install: { type: "llms", url: "https://classic.example/llms.txt" },
          repo: "https://github.com/demo/classic",
        },
      ],
    }),
  );
  const env = { T3EXT_HOME: home, T3EXT_REGISTRY_URL: file };
  for (const target of [
    "https://unrelated.test/demo/classic",
    "https://t3extensions.com/demo/classic/more",
    "http://t3extensions.com/demo/classic",
    "https://t3extensions.com/submit",
    "https://example.com@t3extensions.com/demo/classic",
  ]) {
    await assert.rejects(runInstall({ target, env }), /listing link/);
  }
  await assert.rejects(
    runInstall({ target: "demo/classic", env }),
    /https:\/\/classic\.example\/llms\.txt/,
  );
});
