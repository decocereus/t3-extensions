import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { authenticate, download, overlayId, releasePath } from "../scripts/prebuilt.mjs";
import { hash, repo, seal, verify } from "../scripts/upstream-lib.mjs";

const config = { origin: "https://example.invalid", token: "a".repeat(64) };
const version = "0.1.17-nightly.20261213.6145";
const pin = { repo, tag: "v" + version, commit: "a".repeat(40) };
function fixture(t, hostDigest = overlayId()) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const dir = mkdtempSync(join(tmpdir(), "release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "in"),
    dest = join(dir, "out"),
    file = join(dir, "test.tgz");
  mkdirSync(source);
  writeFileSync(join(source, "index.html"), "test");
  seal(source, pin, hostDigest);
  execFileSync("/usr/bin/tar", ["-czf", file, "-C", source, "."], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  const bytes = readFileSync(file);
  const release = {
    format: 2,
    kind: "host",
    protocol: 2,
    overlay: overlayId(),
    tag: pin.tag,
    commit: pin.commit,
    sha256: hash(file),
    bytes: bytes.length,
  };
  const signed = (data) => ({
    release: data,
    signature: sign(null, Buffer.from(JSON.stringify(data)), privateKey).toString("base64"),
  });
  const envelope = signed(release);
  const requests = [];
  const request = async (url, init) => {
    assert.equal(init.headers.Authorization, "Bearer " + config.token);
    assert.equal(init.redirect, "error");
    requests.push(url);
    const body = url.endsWith("manifest.json") ? JSON.stringify(envelope) : bytes;
    return new Response(body);
  };
  return {
    dest,
    release,
    publicKey,
    bytes,
    envelope,
    requests,
    signed,
    load: () => download(version, dest, config, request, publicKey),
  };
}
test("A matching signed prebuilt installs without a source checkout", async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.load(), pin);
  assert.equal(verify(f.dest).hostDigest, overlayId());
  assert.match(releasePath(version), /^\/v2\/hosts\/[a-f0-9]{64}\/0\.1\.17-nightly/);
  const prefix = config.origin + releasePath(version);
  assert.deepEqual(f.requests, [prefix + "manifest.json", prefix + f.release.sha256 + ".tgz"]);
});
test("Reject altered release, wrong desktop, wrong host and unknown key before download", async (t) => {
  const f = fixture(t);
  assert.throws(() => authenticate(f.envelope, version), /signature/);
  assert.throws(() => authenticate(f.envelope, "1.2.3", f.publicKey), /does not match/);
  assert.throws(
    () => authenticate(f.signed({ ...f.release, overlay: "0".repeat(64) }), version, f.publicKey),
    /does not match/,
  );
  for (const change of [{ format: 1 }, { kind: "extension" }, { protocol: 3 }])
    assert.throws(
      () => authenticate(f.signed({ ...f.release, ...change }), version, f.publicKey),
      /does not match/,
    );
  f.envelope.release.bytes++;
  await assert.rejects(f.load(), /signature/);
  assert.equal(f.requests.length, 1);
  assert.equal(existsSync(f.dest), false);
});
test("Refuse an archive whose receipt names another host", async (t) => {
  const f = fixture(t, "0".repeat(64));
  await assert.rejects(f.load(), /different Tools host/);
});
test("Refuse altered bytes before unpacking and never convert auth errors into misses", async (t) => {
  const f = fixture(t);
  f.bytes[7] ^= 1;
  await assert.rejects(f.load(), /checksum/);
  assert.equal(existsSync(f.dest), false);
  assert.equal(existsSync(join(f.dest, "..", "download.tgz")), false);
  const fetchStatus = (status) =>
    download(version, f.dest, config, async () => new Response(null, { status }), f.publicKey);
  await assert.rejects(fetchStatus(401), /401/);
  assert.equal(await fetchStatus(404), null);
});
