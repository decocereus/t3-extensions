import assert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHTTP from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import test from "node:test";
import { validateListing } from "../../registry/validate.mjs";
import { sha256File } from "../src/archive.mjs";
import { runInstall, runRollback, runUpdate } from "../src/commands.mjs";

function tempDir(t) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3ext-update-test-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeBundle(dir, name, html) {
  const src = NodePath.join(dir, name);
  NodeFS.mkdirSync(src, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(src, "index.html"), html);
  const archive = NodePath.join(dir, `${name}.tar.gz`);
  const res = NodeChildProcess.spawnSync("tar", ["-czf", archive, "-C", src, "."], {
    encoding: "utf8",
  });
  assert.equal(res.status, 0, res.stderr);
  return { archive, sha256: sha256File(archive) };
}

test("update, rollback, and T3-version build matching", async (t) => {
  const dir = tempDir(t);
  const home = NodePath.join(dir, "home");

  const v1 = makeBundle(dir, "v1", "<!doctype html><h1>V1</h1>");
  const v2 = makeBundle(dir, "v2", "<!doctype html><h1>V2</h1>");
  const v2Match = makeBundle(dir, "v2-match", "<!doctype html><h1>V2 Match</h1>");

  let phase = 1;
  let baseUrl = "";
  const server = NodeHTTP.createServer((req, res) => {
    if (req.url === "/registry.json") {
      const listing =
        phase === 1
          ? {
              slug: "demo/app",
              kind: "frontend",
              name: "Demo App",
              tagline: "Demo custom frontend",
              description: "Demo custom frontend description.",
              trust: "frontend",
              repo: "https://github.com/demo/app",
              t3Versions: ["0.1.17"],
              tags: ["demo"],
              author: { name: "Demo", handle: "@demo" },
              install: { type: "url", url: `${baseUrl}/v1.tar.gz`, sha256: v1.sha256 },
              updatedAt: "2026-12-21",
            }
          : phase === 2
            ? {
                slug: "demo/app",
                kind: "frontend",
                name: "Demo App",
                tagline: "Demo custom frontend",
                description: "Demo custom frontend description.",
                trust: "frontend",
                repo: "https://github.com/demo/app",
                t3Versions: ["0.1.18"],
                tags: ["demo"],
                author: { name: "Demo", handle: "@demo" },
                install: { type: "url", url: `${baseUrl}/v2.tar.gz`, sha256: v2.sha256 },
                updatedAt: "2026-12-21",
              }
            : {
                slug: "demo/app",
                kind: "frontend",
                name: "Demo App",
                tagline: "Demo custom frontend",
                description: "Demo custom frontend description.",
                trust: "frontend",
                repo: "https://github.com/demo/app",
                t3Versions: ["0.1.18", "0.1.17"],
                tags: ["demo"],
                author: { name: "Demo", handle: "@demo" },
                install: {
                  type: "url",
                  url: `${baseUrl}/v2.tar.gz`,
                  sha256: v2.sha256,
                  builds: {
                    "0.1.18": { url: `${baseUrl}/v2.tar.gz`, sha256: v2.sha256 },
                    "0.1.17": { url: `${baseUrl}/v2-match.tar.gz`, sha256: v2Match.sha256 },
                  },
                },
                updatedAt: "2026-12-21",
              };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ schemaVersion: 1, listings: [listing] }));
      return;
    }
    const map = {
      "/v1.tar.gz": v1.archive,
      "/v2.tar.gz": v2.archive,
      "/v2-match.tar.gz": v2Match.archive,
    };
    const file = map[req.url];
    if (!file) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/gzip" });
    res.end(NodeFS.readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const env = {
    ...process.env,
    T3EXT_HOME: home,
    T3EXT_REGISTRY_URL: `${baseUrl}/registry.json`,
    T3_VERSION: "0.1.17",
  };

  assert.doesNotThrow(() =>
    validateListing(
      {
        slug: "demo/app",
        kind: "frontend",
        name: "Demo App",
        tagline: "Demo custom frontend",
        description: "Demo custom frontend description.",
        trust: "frontend",
        repo: "https://github.com/demo/app",
        t3Versions: ["0.1.18", "0.1.17"],
        tags: ["demo"],
        author: { name: "Demo", handle: "@demo" },
        install: {
          type: "url",
          url: "https://example.com/v2.tar.gz",
          sha256: v2.sha256,
          builds: { "0.1.17": { url: "https://example.com/v1.tar.gz", sha256: v1.sha256 } },
        },
        screenshots: [{ src: "https://example.com/cover.webp", alt: "Cover" }],
        updatedAt: "2026-12-21",
      },
      "demo--app.json",
      { submission: true },
    ),
  );

  await runInstall({ target: "demo/app", env, out: () => {}, warn: () => {} });
  assert.equal(
    NodeFS.readFileSync(NodePath.join(home, "active/index.html"), "utf8"),
    "<!doctype html><h1>V1</h1>",
  );
  assert.equal((await runUpdate({ env, out: () => {} })).upToDate, true);

  phase = 2;
  await assert.rejects(runUpdate({ env, out: () => {} }), /Refusing to update/);

  phase = 3;
  const check = await runUpdate({ check: true, env, out: () => {} });
  assert.equal(check.updateAvailable, true);
  assert.equal(check.latestSha256, v2Match.sha256);

  const updated = await runUpdate({ env, out: () => {}, warn: () => {} });
  assert.equal(updated.updated, true);
  assert.equal(
    NodeFS.readFileSync(NodePath.join(home, "active/index.html"), "utf8"),
    "<!doctype html><h1>V2 Match</h1>",
  );

  const rolled = runRollback({ env, out: () => {} });
  assert.equal(rolled.rolledBack, true);
  assert.equal(
    NodeFS.readFileSync(NodePath.join(home, "active/index.html"), "utf8"),
    "<!doctype html><h1>V1</h1>",
  );
});
