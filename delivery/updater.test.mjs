// Runs the real updater in a temporary checkout with a fake release feed. No network or desktop app.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { lintTargets, stageHost } from "../scripts/compile.mjs";
import { hash, readJSON, receipt, repo, root, seal, writeJSON } from "../scripts/upstream-lib.mjs";
import { seal as signRelease } from "./feed.mjs";

const old = { repo, tag: "v0.1.16", commit: "b".repeat(40) };
const next = { repo, tag: "v0.1.17", commit: "a".repeat(40) };
const other = { repo, tag: "v0.1.18", commit: "c".repeat(40) };

async function setup(t) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "t3-updater-")));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const dir = join(temp, "checkout");
  const home = join(temp, "home");
  mkdirSync(join(dir, "host/web"), { recursive: true });
  mkdirSync(join(dir, "plugins/clips/web"), { recursive: true });
  cpSync(join(root, "scripts"), join(dir, "scripts"), { recursive: true });
  cpSync(join(root, "integration"), join(dir, "integration"), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "host/web/Workspace.tsx"), "host");
  writeFileSync(join(dir, "plugins/clips/web/index.tsx"), "clips");
  writeJSON(join(dir, "plugins.json"), ["clips"]);
  writeJSON(join(dir, "integration/upstream.json"), old);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "pem" });
  writeFileSync(join(dir, "integration/release-public.pem"), key);
  const settings = join(home, "Library/Application Support/T3 Extensions");
  mkdirSync(settings, { recursive: true });
  writeJSON(join(settings, "releases.json"), {
    origin: "https://releases.invalid",
    token: "a".repeat(64),
  });
  const { overlayId } = await import(pathToFileURL(join(dir, "scripts/prebuilt.mjs")));

  // The installed build predates v2 and records the plugins compiled into it.
  const live = join(dir, "Frontend");
  mkdirSync(live);
  writeFileSync(join(live, "index.html"), old.tag);
  seal(live, old, "0".repeat(64));
  writeJSON(join(live, receipt), {
    ...old,
    plugins: ["clips"],
    files: readJSON(join(live, receipt)).files,
  });

  const feed = join(temp, "feed");
  mkdirSync(feed);
  function release(pin) {
    const build = mkdtempSync(join(temp, "build-"));
    writeFileSync(join(build, "index.html"), pin.tag);
    seal(build, pin, overlayId());
    const archive = join(feed, pin.tag + ".tgz");
    execFileSync("tar", ["-czf", archive, "-C", build, "."], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    writeJSON(
      join(feed, pin.tag + ".json"),
      signRelease(
        {
          format: 2,
          kind: "host",
          protocol: 2,
          overlay: overlayId(),
          tag: pin.tag,
          commit: pin.commit,
          sha256: hash(archive),
          bytes: statSync(archive).size,
        },
        privateKey,
        publicKey,
      ),
    );
  }
  const preload = join(temp, "feed.mjs");
  writeFileSync(
    preload,
    `import { readFileSync } from "node:fs";
globalThis.fetch = async (url) => {
  if (url.endsWith("/v2/current/index.json")) return new Response(null, { status: 404 });
  const [version, file] = new URL(url).pathname.split("/").slice(-2);
  const suffix = file === "manifest.json" ? ".json" : ".tgz";
  return new Response(readFileSync(${JSON.stringify(feed + "/v")} + version + suffix));
};
`,
  );
  const run = (...args) =>
    new Promise((resolve) =>
      execFile(
        process.execPath,
        ["--import", pathToFileURL(preload).href, join(dir, "scripts/upstream.mjs"), ...args],
        { cwd: dir, env: { ...process.env, HOME: home } },
        (error, stdout, stderr) => resolve({ ok: !error, output: stdout + stderr }),
      ),
    );
  const index = () => readFileSync(join(live, "index.html"), "utf8");
  return { dir, live, run, release, index, overlayId };
}

test("An installed v1 build updates to a v2 host and rolls back", async (t) => {
  const u = await setup(t);
  u.release(next);
  const synced = await u.run("sync", "--version", "0.1.17");
  assert.ok(synced.ok, synced.output);
  assert.equal(u.index(), next.tag);
  assert.equal(readJSON(join(u.live, receipt)).hostDigest, u.overlayId());
  assert.deepEqual(readJSON(join(u.dir, "integration/upstream.json")), next);

  const back = await u.run("rollback");
  assert.ok(back.ok, back.output);
  assert.equal(u.index(), old.tag);
  assert.deepEqual(readJSON(join(u.live, receipt)).plugins, ["clips"]);
  assert.deepEqual(readJSON(join(u.dir, "integration/upstream.json")), old);

  const forward = await u.run("rollback");
  assert.ok(forward.ok, forward.output);
  assert.equal(u.index(), next.tag);
});

test("Extension changes keep a prepared host, while host and pin changes invalidate it", async (t) => {
  const u = await setup(t);
  u.release(next);
  const prepare = () => u.run("prepare", "--version", "0.1.17");
  const apply = () => u.run("apply", "--version", "0.1.17");
  assert.ok((await prepare()).ok);

  const web = join(u.dir, "host/web/Workspace.tsx");
  writeFileSync(web, "changed");
  assert.match((await apply()).output, /Tools host changed/);
  writeFileSync(web, "host");

  const pin = join(u.dir, "integration/upstream.json");
  writeJSON(pin, other);
  assert.match((await apply()).output, /pin changed/);
  writeJSON(pin, old);
  assert.equal(u.index(), old.tag);

  writeJSON(join(u.dir, "plugins.json"), []);
  rmSync(join(u.dir, "plugins"), { recursive: true });
  const applied = await apply();
  assert.ok(applied.ok, applied.output);
  assert.equal(u.index(), next.tag);
});

test("Rollback stops when the pin no longer matches the installed build", async (t) => {
  const u = await setup(t);
  u.release(next);
  assert.ok((await u.run("sync", "--version", "0.1.17")).ok);
  writeJSON(join(u.dir, "integration/upstream.json"), other);
  assert.match((await u.run("rollback")).output, /pin changed/);
  assert.equal(u.index(), next.tag);
});

test("The staged host contains no extension code or imports", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "t3-stage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, "extensions");
  stageHost(target, next);
  assert.deepEqual(readdirSync(target).sort(), [".managed", "host"]);
  assert.equal(
    readFileSync(join(target, "host/registry.generated.ts"), "utf8"),
    'export const frontendVersion = "0.1.17";\nexport const hostProtocol = 2;\n',
  );
  stageHost(target, other);
  rmSync(join(target, ".managed"));
  assert.throws(() => stageHost(target, next), /not generated/);
  assert.ok(existsSync(join(target, "host")));
});

test("Host lint targets come from valid touched TS/TSX paths in the patch", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "t3-lint-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const patch = join(dir, "t3.patch");
  writeFileSync(
    patch,
    [
      "diff --git a/apps/web/src/routes/_chat.$threadId.tsx b/apps/web/src/routes/_chat.$threadId.tsx",
      "--- a/apps/web/src/routes/_chat.$threadId.tsx",
      "+++ b/apps/web/src/routes/_chat.$threadId.tsx",
      "@@ -1,2 +1,3 @@",
      "+++ b/apps/web/src/ignored-in-hunk.ts",
      "diff --git a/apps/web/src/components/Sidebar.tsx b/apps/web/src/components/Sidebar.tsx",
      "--- /dev/null",
      "+++ b/apps/web/src/components/Sidebar.tsx",
      "@@ -0,0 +1 @@",
      "+export const Sidebar = () => null;",
      "diff --git a/apps/web/src/bootstrap.ts b/apps/web/src/bootstrap.ts",
      "--- a/apps/web/src/bootstrap.ts",
      "+++ b/apps/web/src/bootstrap.ts",
      "diff --git a/apps/web/src/bootstrap.ts b/apps/web/src/bootstrap.ts",
      "--- a/apps/web/src/bootstrap.ts",
      "+++ b/apps/web/src/bootstrap.ts",
      "diff --git a/apps/web/src/styles.css b/apps/web/src/styles.css",
      "--- a/apps/web/src/styles.css",
      "+++ b/apps/web/src/styles.css",
      "diff --git a/apps/server/src/index.ts b/apps/server/src/index.ts",
      "--- a/apps/server/src/index.ts",
      "+++ b/apps/server/src/index.ts",
      "diff --git a/apps/web/src/old.ts b/apps/web/src/old.ts",
      "--- a/apps/web/src/old.ts",
      "+++ /dev/null",
    ].join("\n") + "\n",
  );
  assert.deepEqual(lintTargets(patch), [
    "apps/web/src/extensions",
    "apps/web/src/routes/_chat.$threadId.tsx",
    "apps/web/src/components/Sidebar.tsx",
    "apps/web/src/bootstrap.ts",
  ]);

  const current = lintTargets();
  assert.equal(current[0], "apps/web/src/extensions");
  assert.ok(current.includes("apps/web/src/bootstrap.ts"));

  for (const bad of [
    "apps/web/src/$(whoami).tsx",
    "apps/web/src/${HOME}.tsx",
    "apps/web/src/a;b.ts",
    "apps/web/src/../escape.ts",
  ]) {
    writeFileSync(patch, `--- a/x\n+++ b/${bad}\n`);
    assert.throws(() => lintTargets(patch), /Invalid lint target/);
  }
});
