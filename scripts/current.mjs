// The signed record of current Tools releases. Each entry pairs one exact T3 version with the
// frontend built for it and the companion source that frontend was built from.
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { client, openEnvelope, publicKey, readLimited } from "./prebuilt.mjs";
import { readJSON, root, versionOf, writeJSON } from "./upstream-lib.mjs";

export const currentPath = "/v2/current/index.json";
export const currentLimit = 1024 * 1024;
export const companionPath = (sha256) => "/v2/companions/" + sha256 + ".tgz";
export const maxArchive = 95_000_000;

const HASH = /^[a-f0-9]{64}$/;
const COMMIT = /^[a-f0-9]{40}$/;
const ENTRY = ["tag", "commit", "overlay", "sha256", "bytes", "companion"];
const COMPANION = ["revision", "builtAt", "digest", "sha256", "bytes", "hostVersion", "node"];
const seenFile = join(root, ".updates", "current.json");

const exactly = (value, keys) =>
  value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));
const size = (value) => Number.isSafeInteger(value) && value > 0 && value <= maxArchive;
const tagged = (tag) => {
  try {
    return tag === "v" + versionOf(tag);
  } catch {
    return false;
  }
};

export function validEntry(entry) {
  const companion = entry?.companion;
  return (
    exactly(entry, ENTRY) &&
    tagged(entry.tag) &&
    COMMIT.test(entry.commit) &&
    HASH.test(entry.overlay) &&
    HASH.test(entry.sha256) &&
    size(entry.bytes) &&
    exactly(companion, COMPANION) &&
    COMMIT.test(companion.revision) &&
    Number.isSafeInteger(companion.builtAt) &&
    companion.builtAt > 0 &&
    HASH.test(companion.digest) &&
    HASH.test(companion.sha256) &&
    size(companion.bytes) &&
    /^\d+\.\d+\.\d+$/.test(companion.hostVersion) &&
    Number.isSafeInteger(companion.node) &&
    companion.node > 0
  );
}

export function authenticateCurrent(envelope, key = publicKey) {
  const current = openEnvelope(envelope, key);
  if (
    !exactly(current, ["format", "kind", "revision", "releases"]) ||
    current.format !== 2 ||
    current.kind !== "current" ||
    !Number.isSafeInteger(current.revision) ||
    current.revision < 1 ||
    !Array.isArray(current.releases) ||
    !current.releases.every(validEntry) ||
    new Set(current.releases.map((entry) => entry.tag)).size !== current.releases.length
  )
    throw Error("Invalid current release record. Nothing was changed.");
  return current;
}

// Returns null when the feed has no record. An older signed copy is a replay, also after a restart.
export async function readCurrent(
  config,
  { request = fetch, key = publicKey, seen = seenFile } = {},
) {
  const response = await client(config, request)(currentPath, 12000);
  if (response.status === 404) return null;
  if (!response.ok) throw Error("Tools update service returned " + response.status + ".");
  const current = authenticateCurrent(
    JSON.parse(await readLimited(response.body, currentLimit)),
    key,
  );
  const last = existsSync(seen) ? readJSON(seen) : null;
  const known = last?.origin === config.origin ? last.revision : 0;
  if (current.revision < known) throw Error("The release feed sent an older release record.");
  if (current.revision > known) {
    mkdirSync(dirname(seen), { recursive: true, mode: 0o700 });
    writeJSON(seen, { origin: config.origin, revision: current.revision });
  }
  return current;
}

export const releaseFor = (current, version) =>
  current?.releases.find((entry) => entry.tag === "v" + versionOf(version)) ?? null;
