import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { overlayId, releasePath } from "../scripts/prebuilt.mjs";
import { authenticateCurrent, companionPath, currentPath } from "../scripts/current.mjs";
import { repo, root, writeJSON } from "../scripts/upstream-lib.mjs";
import { catalogPath, extensionPath, packExtensions, sources } from "./extensions.mjs";
import { createFeed } from "./feed.mjs";
import { fakeRelease, origin, tokens } from "./fake-r2.mjs";
import { buildEnv, localRelease, publisherFeed, run, signingKey } from "./local-release.mjs";

const version = "0.1.17-nightly.20261213.6145";
const pin = { repo, tag: "v" + version, commit: "a".repeat(40) };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "t3-local-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, "checkout");
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  const commit = () => {
    git("add", "-A");
    git(
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@t.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "x",
    );
    git("push", "-q", "origin", "main");
  };
  const plugin = (version) =>
    writeJSON(join(cwd, "plugins/clips/plugin.json"), {
      api: 2,
      id: "clips",
      name: "Clips",
      version,
      engines: { t3Host: "^2.0.0" },
      trust: "web",
      web: { entry: "web/dist/index.html" },
      activationEvents: [],
      permissions: [],
      contributes: { views: [{ id: "clips.main", title: "Clips" }] },
    });
  mkdirSync(join(cwd, "integration"), { recursive: true });
  mkdirSync(join(cwd, "plugins/clips"), { recursive: true });
  mkdirSync(join(cwd, "dist"));
  writeFileSync(join(cwd, ".gitignore"), "dist/\n");
  writeFileSync(join(cwd, "dist/keep"), "existing");
  writeJSON(join(cwd, "integration/upstream.json"), pin);
  plugin("1.0.0");
  for (const path of [
    "host/web",
    "host/server.mjs",
    "integration/t3.patch",
    "packaging",
    "package.json",
    "scripts",
  ])
    cpSync(join(root, path), join(cwd, path), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(dir, "origin.git")]);
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", join(dir, "origin.git"));
  commit();

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "pem" });
  const remote = fakeRelease();
  const built = [];
  const state = { text: "clips" };
  const options = {
    cwd,
    key,
    resolve: () => pin,
    readKey: () => privateKey,
    openFeed: () => createFeed({ origin, token: tokens.PUBLISH_TOKEN, request: remote.request }),
    log() {},
    async build({ cwd: source }) {
      built.push(source);
      const dist = join(source, "dist");
      assert.equal(existsSync(dist), false);
      mkdirSync(join(source, "plugins/clips/web/dist"), { recursive: true });
      writeFileSync(join(source, "plugins/clips/web/dist/index.html"), state.text);
      await packExtensions({
        dir: join(dist, "extensions"),
        extensions: sources(join(source, "plugins")),
      });
      writeFileSync(join(dist, "frontend.tgz"), "host");
      writeJSON(join(dist, "pin.json"), { ...pin, hostDigest: overlayId() });
    },
  };
  const puts = () => remote.requests.filter((r) => r.startsWith("PUT"));
  const clean = () => {
    for (const source of built) assert.equal(existsSync(dirname(source)), false);
    assert.equal(readFileSync(join(cwd, "dist/keep"), "utf8"), "existing");
  };
  return {
    ...remote,
    built,
    clean,
    commit,
    cwd,
    dir,
    git,
    key,
    options,
    plugin,
    privateKey,
    puts,
    state,
  };
}

test("A dry run builds and cleans up without credentials", async (t) => {
  const { options, clean, built, requests } = setup(t);
  const refuse = () => assert.fail("A dry run must not read credentials.");
  await localRelease({ ...options, readKey: refuse, openFeed: refuse });
  assert.equal(built.length, 1);
  assert.deepEqual(requests, []);
  clean();
});

test("Publishing uploads the host, extensions, catalog, companion and release record in order", async (t) => {
  const { options, clean, git, key, objects, puts } = setup(t);
  await localRelease({ ...options, publish: true });
  const paths = puts().map((r) => r.slice(4));
  const host = releasePath(version);
  const clips = extensionPath("clips", "1.0.0");
  const order = [currentPath, host, clips, catalogPath, "/v2/companions/"];
  // The first request only asks whether the Worker serves the release record.
  assert.deepEqual(
    paths.map((path) => order.findIndex((base) => path.startsWith(base))),
    [0, 1, 1, 2, 2, 3, 4, 0],
  );
  const record = JSON.parse(objects.get(currentPath.slice(1)).bytes);
  const { revision, releases } = authenticateCurrent(record, key);
  assert.equal(revision, 1);
  assert.equal(releases.length, 1);
  assert.equal(releases[0].tag, pin.tag);
  assert.equal(releases[0].companion.revision, git("rev-parse", "HEAD"));
  assert.ok(objects.has(companionPath(releases[0].companion.sha256).slice(1)));
  const manifest = [...objects].find(([name]) => (host + "manifest.json").endsWith(name))[1];
  const { release } = JSON.parse(manifest.bytes);
  assert.equal(release.revision, git("rev-parse", "HEAD"));
  assert.equal(release.commit, pin.commit);
  await localRelease({ ...options, publish: true });
  // Only the Worker check repeats.
  assert.equal(puts().length, paths.length + 1);
  clean();
});

test("An older Worker stops the release before anything is signed or uploaded", async (t) => {
  const { options, objects } = setup(t);
  const request = async (url, _init) =>
    new URL(url).pathname === currentPath
      ? new Response(null, { status: 404 })
      : assert.fail("Nothing else may be requested.");
  const openFeed = () => createFeed({ origin, token: tokens.PUBLISH_TOKEN, request });
  const readKey = () => assert.fail("The key must not be read.");
  await assert.rejects(
    localRelease({ ...options, publish: true, openFeed, readKey }),
    /Deploy delivery\/worker\.mjs/,
  );
  assert.equal(objects.size, 0);
});

test("Changed contents under a published version stop before signing or uploading", async (t) => {
  const { options, clean, commit, plugin, puts, state } = setup(t);
  await localRelease({ ...options, publish: true });
  const before = puts().length;
  state.text = "changed";
  const readKey = () => assert.fail("The key must not be read.");
  await assert.rejects(localRelease({ ...options, publish: true, readKey }), /Bump its version/);
  assert.equal(puts().length, before + 1);
  plugin("1.0.1");
  commit();
  await localRelease({ ...options, publish: true });
  // Two Worker checks, the extension and its manifest, the catalog, the companion and the record.
  assert.equal(puts().length, before + 7);
  clean();
});

test("Only a clean main that matches origin is built", async (t) => {
  const { options, built, cwd, git } = setup(t);
  writeFileSync(join(cwd, "note"), "x");
  await assert.rejects(localRelease(options), /local changes/);
  rmSync(join(cwd, "note"));
  git("switch", "-qc", "other");
  await assert.rejects(localRelease(options), /main branch/);
  git("switch", "-q", "main");
  git("update-ref", "refs/remotes/origin/main", git("commit-tree", "HEAD^{tree}", "-m", "y"));
  await assert.rejects(localRelease(options), /origin\/main/);
  git("fetch", "-q", "origin");
  const resolve = () => ({ ...pin, commit: "b".repeat(40) });
  await assert.rejects(localRelease({ ...options, resolve }), /tag moved/);
  assert.equal(built.length, 0);
});

test("Untracked docs are allowed, but tracked edits and other untracked files are not", async (t) => {
  const { options, built, commit, cwd, git } = setup(t);
  const guide = join(cwd, "docs/guide.md");
  mkdirSync(join(cwd, "docs"));
  writeFileSync(guide, "guide");
  commit();
  writeFileSync(join(cwd, "docs/draft notes.md"), "draft");
  await localRelease(options);
  assert.equal(existsSync(built[0]), false);

  writeFileSync(guide, "edited");
  await assert.rejects(localRelease(options), /local changes/);
  git("add", "docs/guide.md");
  await assert.rejects(localRelease(options), /local changes/);
  git("restore", "--staged", "--worktree", "docs/guide.md");
  for (const path of ["host/new.mjs", "plugins/clips/docs/new.mjs"]) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), "new");
    await assert.rejects(localRelease(options), /local changes/);
    rmSync(join(cwd, path));
  }
  assert.equal(built.length, 1);
});

test("Extensions come from the committed archive, not from ignored folders", async (t) => {
  const { options, cwd, objects } = setup(t);
  writeFileSync(join(cwd, ".git/info/exclude"), "plugins/extra/\n");
  mkdirSync(join(cwd, "plugins/extra"));
  const manifest = readFileSync(join(cwd, "plugins/clips/plugin.json"), "utf8");
  writeFileSync(join(cwd, "plugins/extra/plugin.json"), manifest.replaceAll("clips", "extra"));
  await localRelease({ ...options, publish: true });
  const names = [...objects.keys()];
  assert.ok(names.some((name) => name.includes("extensions/clips/")));
  assert.ok(!names.some((name) => name.includes("extra")));
});

test("A failed build, a changed checkout and a stopped release publish nothing and clean up", async (t) => {
  const { options, clean, cwd, requests } = setup(t);
  const readKey = () => assert.fail("The key must not be read.");
  const attempt = (after, extra) =>
    localRelease({
      ...options,
      ...extra,
      publish: true,
      readKey,
      async build(args) {
        await options.build(args);
        after();
      },
    });
  const fail = () => {
    throw Error("build failed");
  };
  await assert.rejects(attempt(fail), /build failed/);
  const controller = new AbortController();
  const stop = () => controller.abort(Error("Release stopped."));
  await assert.rejects(attempt(stop, { signal: controller.signal }), /stopped/);
  await assert.rejects(
    attempt(() => writeFileSync(join(cwd, "note"), "x")),
    /local changes/,
  );
  assert.deepEqual(requests, []);
  clean();
});

test("The Keychain value must be a base64 PEM for the shipped public key and never reaches an error", (t) => {
  const { key, privateKey } = setup(t);
  const encode = (value) =>
    Buffer.from(value.export({ type: "pkcs8", format: "pem" })).toString("base64");
  assert.ok(signingKey(key, () => encode(privateKey) + "\n").equals(privateKey));
  const other = generateKeyPairSync("ed25519").privateKey;
  assert.throws(() => signingKey(key, () => encode(other)), /does not match/);
  const secret = () => "c2VjcmV0";
  assert.throws(
    () => signingKey(key, secret),
    (e) => !/c2Vj|secret/.test(e.message) && !e.cause,
  );
});

test("The feed needs publisher settings for the enrolled origin", async (t) => {
  const { dir, request } = setup(t);
  const file = join(dir, "releases.json");
  const state = join(dir, "publisher");
  mkdirSync(state);
  assert.throws(() => publisherFeed({ file }), /setup\.mjs/);
  writeJSON(file, { origin, token: tokens.DOWNLOAD_TOKEN });
  writeJSON(join(state, "worker-secrets.json"), tokens);
  writeJSON(join(state, "setup.json"), { origin: "https://other.invalid" });
  assert.throws(() => publisherFeed({ file }), /does not match the feed/);
  writeJSON(join(state, "setup.json"), { origin });
  assert.equal(await publisherFeed({ file, request }).read(catalogPath), null);
  writeFileSync(join(state, "worker-secrets.json"), "topsecret");
  assert.throws(
    () => publisherFeed({ file }),
    (e) => !/topsecret/.test(e.message) && !e.cause,
  );
});

test("Build commands get no release credentials and stop with their children", async (t) => {
  const { dir } = setup(t);
  const env = buildEnv({ PATH: "/bin", T3_PUBLISH_TOKEN: "x", CLOUDFLARE_API_TOKEN: "x" });
  assert.deepEqual(Object.keys(env), ["PATH", "NODE_OPTIONS"]);
  await assert.rejects(run("/usr/bin/false", [], { cwd: dir }), /failed/);
  const controller = new AbortController();
  // The nested sleep would keep the group alive if only the shell were stopped.
  const stopped = run("/bin/sh", ["-c", "sleep 30 & echo $! > pid; wait"], {
    cwd: dir,
    signal: controller.signal,
  });
  const file = join(dir, "pid");
  while (!existsSync(file) || !readFileSync(file, "utf8").trim())
    await new Promise((done) => setTimeout(done, 10));
  controller.abort(Error("Release stopped."));
  await assert.rejects(stopped, /stopped/);
  const pid = Number(readFileSync(file, "utf8"));
  const alive = () => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 100 && alive(); i++) await new Promise((done) => setTimeout(done, 20));
  assert.equal(alive(), false);
});

test("a scheduled release builds the selected tag and leaves the checkout pin alone", async (t) => {
  const { options, cwd, objects, key, clean } = setup(t);
  const target = { ...pin, tag: "v0.1.18", commit: "d".repeat(40) };
  await localRelease({
    ...options,
    publish: true,
    target,
    resolve: (v) => {
      assert.equal(v, "0.1.18");
      return target;
    },
    build: async (ctx) => {
      await options.build(ctx);
      assert.equal(ctx.version, "0.1.18");
      writeFileSync(
        join(ctx.cwd, "dist/pin.json"),
        JSON.stringify({ ...target, hostDigest: overlayId() }),
      );
    },
  });
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, "integration/upstream.json"))), pin);
  const current = authenticateCurrent(JSON.parse(objects.get(currentPath.slice(1)).bytes), key);
  assert.equal(current.releases[0].tag, target.tag);
  clean();
});
