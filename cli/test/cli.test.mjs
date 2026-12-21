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
  runRegistry,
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

test("decentralized manifest URL, @namespace, local registry config, use, status, and reset", async (t) => {
  const dir = tempDir(t);
  const home = NodePath.join(dir, "home");

  const distDir = NodePath.join(dir, "frontend-src", "dist");
  NodeFS.mkdirSync(NodePath.join(distDir, "assets"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(distDir, "index.html"), "<!doctype html><h1>Profiles</h1>");
  NodeFS.writeFileSync(NodePath.join(distDir, "assets/app.js"), "console.log('profiles');");
  const bundleFile = NodePath.join(dir, "profiles.tar.gz");
  const bundleHash = packTarGz(NodePath.join(dir, "frontend-src"), bundleFile);

  const teamDir = NodePath.join(dir, "team-src");
  NodeFS.mkdirSync(teamDir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(teamDir, "index.html"), "<!doctype html><h1>Team UI</h1>");
  const teamBundle = NodePath.join(dir, "team.tar.gz");
  const teamHash = packTarGz(teamDir, teamBundle);

  let baseUrl = "";
  const profilesManifest = () => ({
    $schema: "https://t3extensions.com/schema/frontend.json",
    name: "profiles",
    title: "Profiles",
    tagline: "Profile switcher for T3 Code",
    description: "Adds workspace profiles to T3 Code.",
    repo: "https://github.com/demo/profiles",
    t3Versions: ["0.1.18"],
    tags: ["profiles", "workspace"],
    author: { name: "Demo", handle: "@demo" },
    install: {
      type: "url",
      url: `${baseUrl}/profiles.tar.gz`,
      sha256: bundleHash,
    },
    screenshots: [{ src: "https://example.com/profiles.webp", alt: "Profiles" }],
    updatedAt: "2026-12-21",
  });

  const teamManifest = () => ({
    $schema: "https://t3extensions.com/schema/frontend.json",
    name: "internal",
    title: "Team Internal",
    tagline: "Internal team T3 Code layout",
    description: "Custom internal frontend hosted privately.",
    repo: "https://github.com/team/t3-ui",
    t3Versions: ["0.1.18"],
    tags: ["internal"],
    author: { name: "Team", handle: "@team" },
    install: {
      type: "url",
      url: `${baseUrl}/team.tar.gz`,
      sha256: teamHash,
    },
    screenshots: [{ src: "https://example.com/team.webp", alt: "Team UI" }],
    updatedAt: "2026-12-21",
  });

  baseUrl = await startFixtureServer(t, {
    "/r/registries.json": (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ "@demo": `${baseUrl}/demo/{name}.json` }));
    },
    "/registry.json": (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          schemaVersion: 2,
          registries: { "@demo": `${baseUrl}/demo/{name}.json` },
          listings: [
            {
              slug: "demo/profiles",
              ref: "@demo/profiles",
              namespace: "@demo",
              manifestUrl: `${baseUrl}/demo/profiles.json`,
              ...profilesManifest(),
            },
          ],
        }),
      );
    },
    "/demo/profiles.json": (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(profilesManifest()));
    },
    "/team/internal.json": (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(teamManifest()));
    },
    "/profiles.tar.gz": (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/gzip" });
      res.end(NodeFS.readFileSync(bundleFile));
    },
    "/team.tar.gz": (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/gzip" });
      res.end(NodeFS.readFileSync(teamBundle));
    },
  });

  const env = {
    ...process.env,
    T3EXT_HOME: home,
    T3EXT_REGISTRY_URL: `${baseUrl}/registry.json`,
    T3EXT_REGISTRIES_URL: `${baseUrl}/r/registries.json`,
  };
  const out = () => {};

  const items = await runList({ env, out });
  assert.equal(items.length, 1);
  assert.equal(items[0].ref, "@demo/profiles");

  // Info works on both @namespace and direct manifest URL
  const infoByNs = await runInfo({ target: "@demo/profiles", env, out });
  assert.equal(infoByNs.title, "Profiles");
  assert.equal(infoByNs.manifestUrl, `${baseUrl}/demo/profiles.json`);

  const infoByUrl = await runInfo({ target: `${baseUrl}/demo/profiles.json`, env, out });
  assert.equal(infoByUrl.title, "Profiles");

  // 1. Install directly from a manifest URL (no central registry lookup needed)
  const directManifest = await runInstall({
    target: `${baseUrl}/demo/profiles.json`,
    env,
    out,
    warn: () => {},
  });
  assert.equal(directManifest.manifestUrl, `${baseUrl}/demo/profiles.json`);
  assert.equal(
    NodeFS.readFileSync(NodePath.join(home, "active/index.html"), "utf8"),
    "<!doctype html><h1>Profiles</h1>",
  );

  // 2. Install via registered @namespace (and t3extensions.com llms.txt URL)
  const viaNs = await runInstall({
    target: "https://t3extensions.com/demo/profiles/llms.txt",
    env,
    out,
    warn: () => {},
  });
  assert.equal(viaNs.ref, "@demo/profiles");
  assert.equal(viaNs.manifestUrl, `${baseUrl}/demo/profiles.json`);

  // 3. Add a local/private namespace in config.json and install from it
  const added = runRegistry({
    action: "add",
    namespace: "@team",
    template: `${baseUrl}/team/{name}.json`,
    env,
    out,
  });
  assert.equal(added["@team"], `${baseUrl}/team/{name}.json`);

  const viaLocalNs = await runInstall({
    target: "@team/internal",
    env,
    out,
    warn: () => {},
  });
  assert.equal(viaLocalNs.ref, "@team/internal");
  assert.equal(
    NodeFS.readFileSync(NodePath.join(home, "active/index.html"), "utf8"),
    "<!doctype html><h1>Team UI</h1>",
  );

  const listedRegs = runRegistry({ action: "list", env, out });
  assert.equal(listedRegs["@team"], `${baseUrl}/team/{name}.json`);

  const afterRemove = runRegistry({ action: "remove", namespace: "@team", env, out });
  assert.equal(afterRemove["@team"], undefined);

  // Reject bad registry namespace or missing {name}
  assert.throws(
    () => runRegistry({ action: "add", namespace: "team", template: "https://x.test/{name}.json", env, out }),
    /namespace starting with @/,
  );
  assert.throws(
    () => runRegistry({ action: "add", namespace: "@team", template: "https://x.test/static.json", env, out }),
    /\{name\}/,
  );

  // Reject bad SHA-256 on bring-your-own archive URL
  await assert.rejects(
    runUse({ target: `${baseUrl}/profiles.tar.gz`, sha256: "0".repeat(64), env, out }),
    /SHA-256 mismatch/,
  );

  // Install directly from a user-supplied archive URL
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
  const regFile = NodePath.join(home, "index.json");
  const mapFile = NodePath.join(home, "registries.json");
  NodeFS.writeFileSync(mapFile, "{}");
  NodeFS.writeFileSync(
    regFile,
    JSON.stringify({
      schemaVersion: 2,
      registries: {},
      listings: [
        {
          slug: "demo/classic",
          ref: "@demo/classic",
          name: "classic",
          title: "Classic",
          install: { type: "llms", url: "https://classic.example/llms.txt" },
          repo: "https://github.com/demo/classic",
        },
      ],
    }),
  );
  const env = {
    T3EXT_HOME: home,
    T3EXT_REGISTRY_URL: regFile,
    T3EXT_REGISTRIES_URL: mapFile,
  };
  for (const target of [
    "https://unrelated.test/demo/classic",
    "https://t3extensions.com/demo/classic/more",
    "http://t3extensions.com/demo/classic",
    "https://t3extensions.com/submit",
    "https://example.com@t3extensions.com/demo/classic",
  ]) {
    await assert.rejects(runInstall({ target, env }), /Expected @owner\/name/);
  }
  await assert.rejects(
    runInstall({ target: "@demo/classic", env }),
    /https:\/\/classic\.example\/llms\.txt/,
  );
});
