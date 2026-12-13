import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { downloadExtension, listCatalog } from "./catalog.mjs";
import { extension, temporary } from "./fixtures.mjs";
import { packExtension, signExtension } from "./package.mjs";
import { readManifest } from "./registry.mjs";
import { createStore } from "./store.mjs";

const { publicKey: key, privateKey } = generateKeyPairSync("ed25519");
const seal = (release) => ({
  release,
  signature: sign(null, Buffer.from(JSON.stringify(release)), privateKey).toString("base64"),
});
let feeds = 0;
async function feed(t) {
  const dir = temporary(t);
  const source = extension(join(dir, "source"), "notes", { version: "1.0.0+build.1" });
  const archive = await packExtension(source);
  const manifest = readManifest(source);
  const envelope = signExtension(archive, manifest, privateKey);
  const { id, name, version, trust, engines } = manifest;
  const { sha256, bytes } = envelope.release;
  const entry = { id, name, version, trust, engines, sha256, bytes };
  const catalog = (revision, extensions = [entry]) =>
    seal({ format: 2, kind: "catalog", revision, extensions });
  const config = { origin: `https://feed-${++feeds}.example.invalid`, token: "a".repeat(64) };
  const base = "/v2/extensions/notes/1.0.0+build.1/";
  const files = {
    "/v2/catalog/index.json": JSON.stringify(catalog(3)),
    [base + "manifest.json"]: JSON.stringify(envelope),
    [base + sha256 + ".t3ext"]: archive,
  };
  const requests = [];
  const request = async (url, init) => {
    assert.ok(url.startsWith(config.origin + "/v2/"), url);
    assert.equal(init.headers.Authorization, "Bearer " + config.token);
    assert.equal(init.redirect, "error");
    const path = url.slice(config.origin.length);
    requests.push(path);
    return path in files ? new Response(files[path]) : new Response("", { status: 404 });
  };
  const options = { config, request, key };
  return { dir, archive, envelope, entry, catalog, config, base, files, requests, options };
}

test("Read the signed catalog, and refuse a forged, altered or older one", async (t) => {
  const f = await feed(t);
  assert.deepEqual(await listCatalog(f.options), [f.entry]);
  const set = (value) => (f.files["/v2/catalog/index.json"] = JSON.stringify(value));
  const bad = [
    { ...f.catalog(4), signature: f.catalog(5).signature },
    f.catalog(2),
    f.catalog(4, [{ ...f.entry, url: "https://example.invalid/evil" }]),
    f.catalog(4, [{ ...f.entry, id: "../notes" }]),
    f.catalog(4, [f.entry, f.entry]),
    seal({ format: 1, kind: "catalog", revision: 4, extensions: [] }),
    {},
  ];
  for (const value of bad) {
    set(value);
    await assert.rejects(listCatalog(f.options), (error) => error.status === 400);
  }
  f.files["/v2/catalog/index.json"] = " ".repeat(1024 * 1024 + 1);
  await assert.rejects(listCatalog(f.options), /oversized/);
  set(f.catalog(4, []));
  assert.deepEqual(await listCatalog(f.options), []);
  delete f.files["/v2/catalog/index.json"];
  assert.deepEqual(await listCatalog(f.options), []);
  assert.deepEqual(await listCatalog({ ...f.options, config: null }), []);
  const offline = { ...f.options, request: () => Promise.reject(Error("secret url")) };
  await assert.rejects(listCatalog(offline), {
    status: 503,
    message: "The release feed is offline.",
  });
  const http = { ...f.options, config: { ...f.config, origin: "http://example.invalid" } };
  await assert.rejects(listCatalog(http), /secure origin/);
});

test("Download only the bytes named by the catalog and the signed release", async (t) => {
  const f = await feed(t);
  const download = (name, changes = {}) =>
    downloadExtension(
      { id: "notes", version: "1.0.0+build.1", destination: join(f.dir, name), ...changes },
      f.options,
    );
  assert.deepEqual(await download("good"), f.envelope.release);
  assert.deepEqual(readFileSync(join(f.dir, "good")), f.archive);
  assert.deepEqual(f.requests, Object.keys(f.files));
  await assert.rejects(download("missing", { version: "2.0.0" }), { status: 404 });
  const path = f.base + f.entry.sha256 + ".t3ext";
  f.files[path] = Buffer.concat([f.archive, Buffer.from("x")]);
  await assert.rejects(download("long"), /signed size/);
  const changed = Buffer.from(f.archive);
  changed[50] ^= 1;
  f.files[path] = changed;
  await assert.rejects(download("changed"), /checksum/);
  const other = signExtension(changed, { id: "notes", version: "1.0.0+build.1" }, privateKey);
  f.files[f.base + "manifest.json"] = JSON.stringify(other);
  await assert.rejects(download("swapped"), /does not match the catalog/);
});

test("Install a catalog version as signed, and leave it disabled", async (t) => {
  const f = await feed(t);
  const root = join(f.dir, "repo");
  mkdirSync(root);
  writeFileSync(join(root, "plugins.json"), "[]");
  const storeDir = join(f.dir, "store");
  const catalog = (wanted) => downloadExtension(wanted, f.options);
  const store = createStore({ root, storeDir, key, catalog });
  const item = await store.install({ source: "catalog", id: "notes", version: "1.0.0+build.1" });
  assert.deepEqual(
    [item.provenance, item.digest, item.enabled, item.nativeApproved],
    ["signed", f.entry.sha256, false, false],
  );
  await assert.rejects(store.install({ source: "catalog", id: "notes", version: "9.0.0" }), {
    status: 404,
  });
  assert.equal(existsSync(join(storeDir, "installed/notes/9.0.0")), false);
});
