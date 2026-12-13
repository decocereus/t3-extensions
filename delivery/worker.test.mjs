import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fakeRelease, origin, tokens } from "./fake-r2.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const archive = Buffer.from("archive");
const overlay = "c".repeat(64);
const version = "0.1.17-nightly.20261213.6145";
const host = "/v2/hosts/" + overlay + "/" + version + "/";
const extension = "/v2/extensions/clips/1.0.0-beta.1+build.5/";
const catalog = "/v2/catalog/index.json";

function setup() {
  const { request, objects } = fakeRelease();
  const call = (path, { method = "GET", token = tokens.PUBLISH_TOKEN, body, headers } = {}) =>
    request(origin + path, {
      method,
      body,
      headers: {
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...(body !== undefined ? { "Content-Length": String(Buffer.byteLength(body)) } : {}),
        ...headers,
      },
    });
  const put = async (path, body, headers) =>
    (await call(path, { method: "PUT", body, headers })).status;
  return { call, put, objects };
}
const manifest = (release) =>
  JSON.stringify({
    release: { format: 2, sha256: sha(archive), bytes: archive.length, ...release },
    signature: "x",
  });
const hostManifest = (extra) => manifest({ kind: "host", overlay, tag: "v" + version, ...extra });

test("Every route needs a credential and only the publisher can write", async () => {
  const { call } = setup();
  for (const path of [host + "manifest.json", catalog, "/"])
    for (const token of [null, "c".repeat(64)])
      assert.equal((await call(path, { token })).status, 401);
  const reader = tokens.DOWNLOAD_TOKEN;
  assert.equal((await call(catalog, { token: reader })).status, 404);
  for (const path of [host + sha(archive) + ".tgz", catalog])
    assert.equal((await call(path, { method: "PUT", body: archive, token: reader })).status, 403);
  assert.equal((await call(catalog, { method: "DELETE" })).status, 405);
});

test("Only exact release paths exist", async () => {
  const { call } = setup();
  for (const path of [
    "/v2/hosts/" + overlay + "/main/manifest.json",
    host + sha(archive) + ".t3ext",
    host + "other.json",
    "/v2/extensions/Clips/1.0.0/manifest.json",
    "/v2/extensions/clips/01.0.0/manifest.json",
    "/v2/extensions/clips/1.0.0/" + sha(archive) + ".tgz",
    "/v2/extensions/clips/1.0.0/manifest.json/",
    "/v2/extensions/",
    "/v2/catalog/other.json",
    "/v3/catalog/index.json",
  ])
    assert.equal((await call(path, { method: "PUT", body: "x" })).status, 404, path);
});

test("Archives are immutable and verified, and manifests follow their archive", async () => {
  const { call, put } = setup();
  for (const [base, suffix, good, bad] of [
    [host, ".tgz", hostManifest(), hostManifest({ overlay: "d".repeat(64) })],
    [
      extension,
      ".t3ext",
      manifest({ kind: "extension", id: "clips", version: "1.0.0-beta.1+build.5" }),
      manifest({ kind: "extension", id: "studio", version: "1.0.0-beta.1+build.5" }),
    ],
  ]) {
    const file = base + sha(archive) + suffix;
    assert.equal(await put(base + "manifest.json", good), 409, "archive missing");
    await assert.rejects(put(file, "tampered"), /checksum/);
    assert.equal(await put(file, archive), 201);
    assert.equal(await put(file, archive), 200);
    assert.equal(await put(base + "manifest.json", bad), 400);
    assert.equal(await put(base + "manifest.json", "not json"), 400);
    assert.equal(await put(base + "manifest.json", "null"), 400);
    assert.equal(
      await put(
        base + "manifest.json",
        JSON.stringify({ release: { ...JSON.parse(good).release, bytes: 1 } }),
      ),
      409,
    );
    assert.equal(await put(base + "manifest.json", good), 201);
    assert.equal(await put(base + "manifest.json", good), 409);
    const token = tokens.DOWNLOAD_TOKEN;
    const head = await call(file, { method: "HEAD", token });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), String(archive.length));
    assert.equal(head.body, null);
    assert.deepEqual(Buffer.from(await (await call(file, { token })).arrayBuffer()), archive);
  }
});

test("Uploads need a declared size within the limit for their kind", async () => {
  const { put } = setup();
  const size = (value) => ({ "Content-Length": String(value) });
  assert.equal(await put(host + "manifest.json", "x", size(8193)), 413);
  assert.equal(await put(host + sha(archive) + ".tgz", "x", size(95_000_001)), 413);
  assert.equal(await put(catalog, "x", size(1024 * 1024 + 1)), 413);
  assert.equal(await put(catalog, "x", size("")), 413);
  assert.equal(await put(host + "manifest.json", "x", size(5)), 400);
});

test("The catalog only changes from the revision the publisher read", async () => {
  const { call, put } = setup();
  assert.equal(await put(catalog, "one"), 428);
  assert.equal(await put(catalog, "one", { "If-Match": "*" }), 428);
  assert.equal(await put(catalog, "one", { "If-Match": '"missing"' }), 412);
  assert.equal(await put(catalog, "one", { "If-None-Match": "*" }), 200);
  assert.equal(await put(catalog, "other", { "If-None-Match": "*" }), 412);
  const etag = (await call(catalog)).headers.get("etag");
  assert.equal(await put(catalog, "two", { "If-Match": "W/" + etag }), 200);
  assert.equal(await put(catalog, "three", { "If-Match": etag }), 412);
  assert.equal(await (await call(catalog)).text(), "two");
});

test("Existing v1 releases stay readable and immutable", async () => {
  const { call, put } = setup();
  const base = "/v1/" + overlay + "/" + version + "/";
  assert.equal(await put(base + sha(archive) + ".tgz", archive), 201);
  assert.equal(await put(base + "manifest.json", "{}"), 201);
  assert.equal(await put(base + "manifest.json", "{}"), 409);
  assert.equal(await (await call(base + "manifest.json")).text(), "{}");
});
