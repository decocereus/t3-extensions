import { createHash, verify as checkSignature } from "node:crypto";
import { existsSync, readFileSync, mkdirSync, rmSync, createWriteStream } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { hash, inventory, readJSON, repo, root, verifyHost, versionOf } from "./upstream-lib.mjs";

export const settings = join(
  homedir(),
  "Library",
  "Application Support",
  "T3 Extensions",
  "releases.json",
);
export const publicKey = readFileSync(join(root, "integration/release-public.pem"), "utf8");
export const maxBytes = 95_000_000;
export function overlayId(base = root) {
  const inputs = [hash(join(base, "integration/t3.patch")), inventory(join(base, "host/web"))];
  return createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
}
export function endpoint(url) {
  const origin = new URL(url);
  if (origin.protocol !== "https:" || origin.origin !== url)
    throw Error("Expected a secure release origin.");
  return origin.origin;
}
export function releasePath(version, overlay = overlayId()) {
  return "/v2/hosts/" + overlay + "/" + versionOf(version) + "/";
}
export function openEnvelope(envelope, key = publicKey) {
  const { release, signature } = envelope ?? {};
  if (
    !release ||
    typeof signature !== "string" ||
    !checkSignature(
      null,
      Buffer.from(JSON.stringify(release)),
      key,
      Buffer.from(signature, "base64"),
    )
  )
    throw Error("Invalid release signature. Nothing was changed.");
  return release;
}
export function authenticate(envelope, version, key = publicKey, overlay = overlayId()) {
  const release = openEnvelope(envelope, key);
  if (
    release.format !== 2 ||
    release.kind !== "host" ||
    release.protocol !== 2 ||
    release.tag !== "v" + versionOf(version) ||
    release.overlay !== overlay ||
    !/^[a-f0-9]{40}$/.test(release.commit) ||
    !/^[a-f0-9]{64}$/.test(release.sha256) ||
    !Number.isSafeInteger(release.bytes) ||
    release.bytes <= 0 ||
    release.bytes > maxBytes
  )
    throw Error("This release does not match the requested T3 version and Tools host.");
  return release;
}

// Intermediaries may compress small responses and omit the length.
export async function readLimited(body, limit) {
  const parts = [];
  let size = 0;
  for await (const part of body) {
    size += part.length;
    if (size > limit) throw Error("Invalid release manifest size.");
    parts.push(part);
  }
  return Buffer.concat(parts).toString("utf8");
}

export function client(config, request = fetch) {
  const origin = endpoint(config.origin);
  if (!/^[a-f0-9]{64}$/.test(config.token)) throw Error("Invalid Tools download credential.");
  return (path, ms) =>
    request(origin + path, {
      headers: { Authorization: "Bearer " + config.token, "Accept-Encoding": "identity" },
      redirect: "error",
      signal: AbortSignal.timeout(ms),
    });
}

// Unpacks an archive only after its size and hash match the signed release.
export async function unpack(response, { sha256, bytes: expected }, destination) {
  if (
    !response.ok ||
    (response.headers.has("content-length") &&
      Number(response.headers.get("content-length")) !== expected)
  )
    throw Error("The release download is unavailable or incomplete.");
  const archive = join(dirname(destination), "download.tgz");
  let bytes = 0;
  try {
    await pipeline(
      response.body,
      async function* (source) {
        for await (const chunk of source) {
          bytes += chunk.length;
          if (bytes > expected) throw Error("Release exceeded its signed size.");
          yield chunk;
        }
      },
      createWriteStream(archive, { flags: "wx", mode: 0o600 }),
    );
    if (bytes !== expected || hash(archive) !== sha256) throw Error("Release checksum mismatch.");
    mkdirSync(destination);
    execFileSync("/usr/bin/tar", ["-xzf", archive, "-C", destination], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
  } finally {
    rmSync(archive, { force: true });
  }
}

// `expected` names the overlay and archive a current release record already vouched for.
export async function download(
  version,
  destination,
  config,
  request = fetch,
  key = publicKey,
  expected = {},
) {
  const overlay = expected.overlay ?? overlayId();
  const get = client(config, request);
  const base = releasePath(version, overlay);
  const index = await get(base + "manifest.json", 12000);
  if (index.status === 404) return null;
  if (!index.ok) throw Error("Tools update service returned " + index.status + ".");
  const envelope = JSON.parse(await readLimited(index.body, 8192));
  const release = authenticate(envelope, version, key, overlay);
  if (expected.sha256 && expected.sha256 !== release.sha256)
    throw Error("The frontend does not match the current release record.");
  await unpack(await get(base + release.sha256 + ".tgz", 180000), release, destination);
  const meta = verifyHost(destination, release.overlay);
  if (
    meta.tag !== release.tag ||
    meta.commit !== release.commit ||
    existsSync(join(destination, "studio-connect.json"))
  )
    throw Error("Unexpected frontend contents.");
  return { repo, tag: meta.tag, commit: meta.commit };
}

export function configuredFeed() {
  return existsSync(settings) ? readJSON(settings) : null;
}
