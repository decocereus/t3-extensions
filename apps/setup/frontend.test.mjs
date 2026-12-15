import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import test from "node:test";
import { frontendServer, probe, serverKey } from "./frontend.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const header = "x-t3code-desktop-frontend";
const signature = "x-t3code-frontend-proof";
const watch = "/@t3code/desktop-frontend";
const nonce = () => randomBytes(16).toString("hex");
const message = (n, id, url, status, type, digest) =>
  Buffer.from(JSON.stringify(["t3code-frontend-v1", n, id, url, status, type, digest]));

async function fixture(t, authorize = () => true) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "t3-setup-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const put = (name, body) => writeFileSync(join(directory, name), body);
  put("index.html", "T3");
  put("app.js", "start()");
  put(
    "extensions-release.json",
    JSON.stringify({ files: { "index.html": hash("T3"), "app.js": hash("start()") } }),
  );
  put(
    "studio-connect.json",
    JSON.stringify({ url: "http://127.0.0.1:6543/" + "a".repeat(64) + "/" }),
  );
  const key = serverKey(directory);
  const server = frontendServer({ key, directory, authorize });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const port = server.address().port;
  const get = (path, headers = { [header]: nonce() }) =>
    fetch("http://127.0.0.1:" + port + path, { headers });
  return { put, get, port, directory };
}

test("T3 can pin the server key and verify challenges and assets", async (t) => {
  const { get, port, directory } = await fixture(t);
  assert.equal(statSync(join(directory, "frontend-key.pem")).mode & 0o777, 0o600);
  assert.equal(await probe(serverKey(directory), port), true);
  const token = nonce();
  const stream = await get(watch, { [header]: token });
  const id = stream.headers.get(header);
  const key = createPublicKey({
    key: Buffer.from(stream.headers.get("x-t3code-frontend-key"), "base64url"),
    format: "der",
    type: "spki",
  });
  assert.equal(key.asymmetricKeyType, "ml-dsa-44");
  assert(
    verify(null, message(token, id), key, Buffer.from(stream.headers.get(signature), "base64url")),
  );
  await stream.body.cancel();
  for (const path of ["/", "/app.js?x=1", "/missing", "/studio-connect.json"]) {
    const n = nonce(),
      response = await get(path, { [header]: n });
    assert.equal(response.status, path === "/missing" ? 404 : 200);
    assert.equal(response.headers.get(header), id);
    const signed = Buffer.from(response.headers.get(signature), "base64url");
    const info = [
      id,
      path,
      response.status,
      response.headers.get("content-type"),
      hash(await response.bytes()),
    ];
    assert(verify(null, message(n, ...info), key, signed));
    assert(!verify(null, message(nonce(), ...info), key, signed));
  }
});

test("refuse foreign clients, altered assets, private files and invalid connection data", async (t) => {
  const { get, put } = await fixture(t, () => false);
  assert.equal((await get("/studio-connect.json")).status, 403);
  assert.equal((await get("/", {})).status, 403);
  assert.equal((await get("/", { [header]: nonce(), Origin: "https://example.com" })).status, 403);
  assert.equal((await get("/frontend-key.pem")).status, 404);
  assert.equal((await get("/extensions-release.json")).status, 404);
  assert.equal((await get("/%2e%2e%2fsecrets")).status, 403);
  put("app.js", "altered");
  assert.equal((await get("/app.js")).status, 503);
  const trusted = await fixture(t);
  trusted.put("studio-connect.json", JSON.stringify({ url: "https://example.com" }));
  assert.equal((await trusted.get("/studio-connect.json")).status, 403);
});
