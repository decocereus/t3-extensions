import { createHash } from "node:crypto";
import { createWriteStream, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { ExtensionError, isId, isLabel, isRange, isVersion, root } from "./registry.mjs";
import { MAX_ARCHIVE, MAX_ENVELOPE, authenticateExtension, checkSignature } from "./package.mjs";

const MAX_CATALOG = 1024 * 1024;
const ENTRY = ["id", "name", "version", "trust", "engines", "sha256", "bytes"];
const settings = join(
  homedir(),
  "Library",
  "Application Support",
  "T3 Extensions",
  "releases.json",
);
// The newest catalog seen from each origin. An older signed copy is a replay.
const revisions = new Map();

const unavailable = (message) => new ExtensionError(message, "CATALOG_UNAVAILABLE", 503);
const invalid = (message) => new ExtensionError(message, "INVALID_CATALOG");

export function releaseKey(repo = root) {
  return readFileSync(join(repo, "integration/release-public.pem"), "utf8");
}
export function catalogConfig(file = settings) {
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

function exactly(value, keys) {
  return (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}
export function authenticateCatalog(envelope, key) {
  const { release: catalog, signature } = envelope ?? {};
  if (
    !exactly(envelope, ["release", "signature"]) ||
    !exactly(catalog, ["format", "kind", "revision", "extensions"]) ||
    !Array.isArray(catalog.extensions)
  )
    throw invalid("Invalid extension catalog.");
  const extensions = catalog.extensions.map((entry) => {
    if (
      !exactly(entry, ENTRY) ||
      !isId(entry.id) ||
      !isLabel(entry.name) ||
      !isVersion(entry.version) ||
      !["web", "native"].includes(entry.trust) ||
      !exactly(entry.engines, ["t3Host"]) ||
      !isRange(entry.engines.t3Host) ||
      typeof entry.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(entry.sha256) ||
      !Number.isSafeInteger(entry.bytes) ||
      entry.bytes <= 0 ||
      entry.bytes > MAX_ARCHIVE
    )
      throw invalid("The catalog has an invalid extension.");
    return Object.fromEntries(ENTRY.map((name) => [name, entry[name]]));
  });
  const { format, kind, revision } = catalog;
  if (format !== 2 || kind !== "catalog" || !Number.isSafeInteger(revision) || revision < 0)
    throw invalid("Invalid extension catalog.");
  if (!checkSignature({ format, kind, revision, extensions }, signature, key))
    throw new ExtensionError("Invalid extension catalog signature.", "INVALID_SIGNATURE");
  if (new Set(extensions.map((entry) => entry.id + "@" + entry.version)).size !== extensions.length)
    throw invalid("The catalog lists a version twice.");
  return { revision, extensions };
}

function client(config, request) {
  if (!config)
    throw unavailable("This Mac is not enrolled in the release feed. Install a package file.");
  const origin = URL.parse(config.origin);
  if (origin?.protocol !== "https:" || origin.origin !== config.origin)
    throw unavailable("The release feed needs a secure origin.");
  if (!/^[a-f0-9]{64}$/.test(config.token)) throw unavailable("Invalid release feed credential.");
  return async (path, ms) => {
    let response;
    try {
      response = await request(config.origin + path, {
        headers: { Authorization: "Bearer " + config.token, "Accept-Encoding": "identity" },
        redirect: "error",
        signal: AbortSignal.timeout(ms),
      });
    } catch {
      throw unavailable("The release feed is offline.");
    }
    if (!response.ok && response.status !== 404) {
      await response.body?.cancel();
      throw unavailable("The release feed returned " + response.status + ".");
    }
    return response;
  };
}
async function json(response, limit) {
  const parts = [];
  let bytes = 0;
  for await (const part of response.body) {
    bytes += part.length;
    if (bytes > limit) throw invalid("The release feed sent an oversized response.");
    parts.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw invalid("The release feed sent invalid JSON.");
  }
}

// An unenrolled Mac has an empty catalog, not an error.
export async function listCatalog({
  config = catalogConfig(),
  request = fetch,
  key = releaseKey(),
} = {}) {
  if (!config) return [];
  const response = await client(config, request)("/v2/catalog/index.json", 12000);
  if (response.status === 404) return [];
  const { revision, extensions } = authenticateCatalog(await json(response, MAX_CATALOG), key);
  if (revision < (revisions.get(config.origin) ?? 0))
    throw invalid("The release feed sent an older catalog.");
  revisions.set(config.origin, revision);
  return extensions;
}

// Downloads one package to `destination` and returns its verified release.
export async function downloadExtension(
  { id, version, destination },
  { config = catalogConfig(), request = fetch, key = releaseKey() } = {},
) {
  if (!isId(id) || !isVersion(version))
    throw new ExtensionError("Choose an extension ID and version.");
  const get = client(config, request);
  const entry = (await listCatalog({ config, request, key })).find(
    (item) => item.id === id && item.version === version,
  );
  if (!entry) throw new ExtensionError(`${id} ${version} is not in the catalog.`, "NOT_FOUND", 404);
  const base = `/v2/extensions/${id}/${version}/`;
  const manifest = await get(base + "manifest.json", 12000);
  if (manifest.status === 404) throw unavailable("The release is not available yet.");
  const release = authenticateExtension(await json(manifest, MAX_ENVELOPE), key);
  if (["id", "version", "sha256", "bytes"].some((name) => release[name] !== entry[name]))
    throw invalid("The release does not match the catalog.");
  const response = await get(base + release.sha256 + ".t3ext", 180000);
  if (response.status === 404) throw unavailable("The release is not available yet.");
  const hash = createHash("sha256");
  let bytes = 0;
  await pipeline(
    response.body,
    async function* (source) {
      for await (const chunk of source) {
        bytes += chunk.length;
        if (bytes > release.bytes) throw invalid("The release exceeded its signed size.");
        hash.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(destination, { flags: "wx", mode: 0o600 }),
  );
  if (bytes !== release.bytes || hash.digest("hex") !== release.sha256)
    throw invalid("The release checksum does not match.");
  return release;
}
