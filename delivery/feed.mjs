import { createReadStream, statSync } from "node:fs";
import { sign } from "node:crypto";
import { endpoint, openEnvelope, publicKey, readLimited } from "../scripts/prebuilt.mjs";

export function seal(release, privateKey, key = publicKey) {
  const signature = sign(null, Buffer.from(JSON.stringify(release)), privateKey).toString("base64");
  const envelope = { release, signature };
  // Catches a signing key that does not match the key shipped to clients.
  openEnvelope(envelope, key);
  return envelope;
}

export function createFeed({ origin, token, request = fetch }) {
  if (!origin || !token) throw Error("Configure the release Worker before publishing.");
  const base = endpoint(origin);
  const send = (path, init, ms) =>
    request(base + path, {
      ...init,
      headers: {
        Authorization: "Bearer " + token,
        "Accept-Encoding": "identity",
        ...init?.headers,
      },
      redirect: "error",
      signal: AbortSignal.timeout(ms),
    });
  async function read(path, limit = 8192) {
    const res = await send(path, {}, 12000);
    if (res.status === 404) return null;
    if (!res.ok) throw Error("Release lookup failed (" + res.status + ").");
    return { etag: res.headers.get("etag"), value: JSON.parse(await readLimited(res.body, limit)) };
  }
  async function put(path, file, headers = {}) {
    const res = await send(
      path,
      {
        method: "PUT",
        headers: { "Content-Length": String(statSync(file).size), ...headers },
        body: createReadStream(file),
        duplex: "half",
      },
      180000,
    );
    if (res.status === 412)
      throw Error("Another publisher changed " + path + ". Prepare it again from the latest copy.");
    if (!res.ok) throw Error("Publishing " + path + " failed (" + res.status + ").");
  }
  // Archives go first, so a manifest never names a file that is missing.
  async function publish({ base: path, archive, name, manifest, sha256, validate }) {
    await put(path + name, archive);
    await put(path + "manifest.json", manifest);
    const saved = await read(path + "manifest.json");
    if (!saved || validate(saved.value).sha256 !== sha256)
      throw Error("Published release could not be verified.");
  }
  // An index upload without a condition changes nothing. A Worker that knows the path answers 428.
  async function serves(path) {
    const init = { method: "PUT", headers: { "Content-Length": "1" }, body: "x" };
    const res = await send(path, init, 12000);
    if (res.status === 428) return true;
    if (res.status === 404) return false;
    throw Error("Release lookup failed (" + res.status + ").");
  }
  return { read, put, publish, serves };
}
