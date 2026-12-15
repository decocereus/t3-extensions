import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authenticateCatalog, downloadExtension } from "../host/catalog.mjs";
import { authenticateExtension } from "../host/package.mjs";
import { compareVersions } from "../host/registry.mjs";
import { download, overlayId, releasePath } from "../scripts/prebuilt.mjs";
import { hash, readJSON, repo, seal, writeJSON } from "../scripts/upstream-lib.mjs";
import { createFeed } from "./feed.mjs";
import { hostPublished, publishHost, signHost } from "./host.mjs";
import {
  catalogPath,
  extensionPath,
  extensionPublished,
  packExtensions,
  prepareCatalog,
  publishCatalog,
  publishExtension,
  signCatalog,
  signPackage,
  source,
  sources,
} from "./extensions.mjs";
import { fakeRelease, origin, tokens } from "./fake-r2.mjs";

const version = "0.1.17-nightly.20261213.6145";
const commit = "a".repeat(40);

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "t3-delivery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { publicKey: key, privateKey } = generateKeyPairSync("ed25519");
  const remote = fakeRelease();
  const feed = createFeed({ origin, token: tokens.PUBLISH_TOKEN, request: remote.request });
  return { dir, key, privateKey, feed, ...remote };
}

function hostArtifact(dir, hostDigest = overlayId()) {
  const build = join(dir, "build");
  const dist = join(dir, "dist");
  mkdirSync(build);
  mkdirSync(dist);
  writeFileSync(join(build, "index.html"), "host");
  seal(build, { repo, tag: "v" + version, commit }, hostDigest);
  execFileSync("tar", ["-czf", join(dist, "frontend.tgz"), "-C", build, "."], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  writeJSON(join(dist, "pin.json"), { repo, tag: "v" + version, commit, hostDigest });
  return dist;
}

test("A signed host is published archive first and installs through the client", async (t) => {
  const { dir: root, key, privateKey, feed, request, requests } = setup(t);
  const dir = hostArtifact(root);
  const release = signHost({ dir, version, commit, revision: "f".repeat(40), privateKey, key });
  assert.deepEqual(Object.keys(release), [
    "format",
    "kind",
    "protocol",
    "overlay",
    "tag",
    "commit",
    "sha256",
    "bytes",
    "revision",
  ]);
  assert.equal(await hostPublished({ feed, version, key }), false);
  assert.equal(await publishHost({ dir, feed, version, key }), true);
  const base = releasePath(version);
  assert.deepEqual(
    requests.filter((r) => r.startsWith("PUT")),
    ["PUT " + base + release.sha256 + ".tgz", "PUT " + base + "manifest.json"],
  );
  assert.equal(await publishHost({ dir, feed, version, key }), false);
  const reader = { origin, token: tokens.DOWNLOAD_TOKEN };
  const pin = await download(version, join(root, "Frontend"), reader, request, key);
  assert.deepEqual(pin, { repo, tag: "v" + version, commit });
});

test("Signing refuses a moved tag, a foreign key and an archive from another host", (t) => {
  const { dir: root, key, privateKey } = setup(t);
  const dir = hostArtifact(root);
  const options = { dir, version, commit, privateKey, key };
  assert.throws(() => signHost({ ...options, commit: "b".repeat(40) }), /pin changed/);
  assert.throws(() => signHost({ ...options, key: undefined }), /signature/);
  // Archives built before v2 have no digest next to them.
  const pin = readJSON(join(dir, "pin.json"));
  for (const hostDigest of [undefined, "0".repeat(64)]) {
    writeJSON(join(dir, "pin.json"), { ...pin, hostDigest });
    assert.throws(() => signHost(options), /different Tools host/);
  }
});

function plugin(root, id, version = "1.0.0", text = id) {
  const dir = join(root, "plugins", id);
  mkdirSync(join(dir, "web/dist"), { recursive: true });
  writeFileSync(join(dir, "web/dist/index.html"), text);
  writeJSON(join(dir, "plugin.json"), {
    api: 2,
    id,
    name: id.toUpperCase(),
    version,
    engines: { t3Host: "^2.0.0" },
    trust: "web",
    web: { entry: "web/dist/index.html" },
    activationEvents: ["onView:" + id + ".main"],
    permissions: [],
    contributes: { views: [{ id: id + ".main", title: id }] },
  });
  return source(id, join(root, "plugins"));
}
function releases(t) {
  const context = setup(t);
  const { dir, key, privateKey, feed } = context;
  const artifacts = join(dir, "extensions");
  const index = join(dir, "catalog");
  const common = { dir: artifacts, feed, key };
  return {
    ...context,
    artifacts,
    index,
    async release(extension) {
      await packExtensions({ dir: artifacts, extensions: [extension] });
      signPackage({ dir: artifacts, extension, privateKey, key });
      return publishExtension({ ...common, extension });
    },
    published: (extension) => extensionPublished({ ...common, extension }),
    prepare: (extensions) => prepareCatalog({ dir: index, artifacts, feed, extensions, key }),
    sign: () => signCatalog({ dir: index, privateKey, key }),
    publish: () => publishCatalog({ dir: index, feed, key }),
    live: async () => authenticateCatalog((await feed.read(catalogPath, 1024 * 1024)).value, key),
  };
}

test("Extensions are released from source folders, whatever is enabled locally", async (t) => {
  const r = releases(t);
  plugin(r.dir, "studio");
  plugin(r.dir, "clips");
  writeJSON(join(r.dir, "plugins.json"), []);
  const found = sources(join(r.dir, "plugins"));
  assert.deepEqual(
    found.map((e) => e.id),
    ["clips", "studio"],
  );
  for (const extension of found) assert.equal(await r.release(extension), true);
  const clips = found[0];
  const file = join(r.artifacts, "clips-1.0.0.t3ext");
  const saved = await r.feed.read(extensionPath("clips", "1.0.0") + "manifest.json");
  // The published manifest doubles as the detached signature for a downloaded package.
  assert.deepEqual(saved.value, readJSON(file + ".sig.json"));
  const release = authenticateExtension(saved.value, r.key);
  assert.deepEqual(release, {
    format: 2,
    kind: "extension",
    id: "clips",
    version: "1.0.0",
    sha256: hash(file),
    bytes: statSync(file).size,
  });
  assert.equal(await r.release(clips), false);
});

test("Changed contents need a new version", async (t) => {
  const r = releases(t);
  await r.release(plugin(r.dir, "clips"));
  const changed = plugin(r.dir, "clips", "1.0.0", "changed");
  await assert.rejects(r.release(changed), /other contents/);
  assert.equal((await r.published(changed)).matches, false);
  assert.equal(await r.release(plugin(r.dir, "clips", "1.0.1", "changed")), true);
});

test("The catalog keeps other entries, never downgrades and increments its revision", async (t) => {
  const r = releases(t);
  const clips = plugin(r.dir, "clips");
  await assert.rejects(
    (async () => {
      await packExtensions({ dir: r.artifacts, extensions: [clips] });
      return r.prepare([clips]);
    })(),
    /before listing/,
  );
  await r.release(clips);
  await r.prepare([clips]);
  r.sign();
  await r.publish();
  const studio = plugin(r.dir, "studio");
  await r.release(studio);
  await r.prepare([studio]);
  r.sign();
  assert.equal((await r.publish()).revision, 2);
  const live = await r.live();
  assert.deepEqual(
    live.extensions.map((e) => e.id),
    ["clips", "studio"],
  );
  assert.deepEqual(Object.keys(live.extensions[0]), [
    "id",
    "name",
    "version",
    "trust",
    "engines",
    "sha256",
    "bytes",
  ]);
  assert.equal(await r.prepare([clips, studio]), null);
  // The companion's own client accepts what was published.
  const destination = join(r.dir, "download.t3ext");
  await downloadExtension(
    { id: "clips", version: "1.0.0", destination },
    { config: { origin, token: tokens.DOWNLOAD_TOKEN }, request: r.request, key: r.key },
  );
  assert.equal(hash(destination), live.extensions[0].sha256);
  const older = plugin(r.dir, "clips", "0.9.0");
  await r.release(older);
  assert.equal(await r.prepare([older]), null);
});

test("A concurrent catalog update is refused instead of overwritten", async (t) => {
  const r = releases(t);
  const clips = plugin(r.dir, "clips");
  const studio = plugin(r.dir, "studio");
  await r.release(clips);
  await r.release(studio);
  await r.prepare([clips]);
  r.sign();
  const other = join(r.dir, "other");
  const options = { dir: other, feed: r.feed, key: r.key };
  await prepareCatalog({ ...options, artifacts: r.artifacts, extensions: [studio] });
  signCatalog({ ...options, privateKey: r.privateKey });
  await r.publish();
  await assert.rejects(publishCatalog(options), /Another publisher/);
  assert.deepEqual(
    (await r.live()).extensions.map((e) => e.id),
    ["clips"],
  );
});

test("A catalog signed by another key is never extended", async (t) => {
  const r = releases(t);
  const clips = plugin(r.dir, "clips");
  await r.release(clips);
  await r.prepare([clips]);
  r.sign();
  await r.publish();
  const file = join(r.index, "index.json");
  const forged = JSON.parse(readFileSync(file));
  forged.release.revision = 9;
  writeJSON(file, forged);
  await assert.rejects(r.publish(), /signature/);
  const { etag } = await r.feed.read(catalogPath, 1024 * 1024);
  await r.feed.put(catalogPath, file, { "If-Match": etag });
  await assert.rejects(r.prepare([clips]), /signature/);
});

test("Version precedence follows SemVer", () => {
  const ordered = [
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-alpha.beta",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0",
    "1.2.0",
    "1.10.0",
  ];
  for (let i = 1; i < ordered.length; i++) {
    assert.ok(compareVersions(ordered[i - 1], ordered[i]) < 0, ordered[i]);
    assert.ok(compareVersions(ordered[i], ordered[i - 1]) > 0, ordered[i]);
  }
  assert.equal(compareVersions("1.0.0+a", "1.0.0+b"), 0);
  assert.throws(() => compareVersions("1.0", "1.0.0"), /Invalid/);
});
