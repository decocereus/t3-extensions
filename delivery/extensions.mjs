import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { authenticateCatalog } from "../host/catalog.mjs";
import { authenticateExtension, packExtension, signExtension } from "../host/package.mjs";
import { isId, isVersion, readManifest } from "../host/registry.mjs";
import { publicKey } from "../scripts/prebuilt.mjs";
import { hash, readJSON, root, writeJSON } from "../scripts/upstream-lib.mjs";
import { seal } from "./feed.mjs";

export const catalogPath = "/v2/catalog/index.json";
export const catalogLimit = 1024 * 1024;
export const extensionPath = (id, version) => "/v2/extensions/" + id + "/" + version + "/";

// Semantic Versioning precedence. Build metadata does not affect it.
export function compareVersions(a, b) {
  const [x, y] = [a, b].map((version) => {
    if (!isVersion(version)) throw Error("Invalid extension version.");
    const [, core, pre] = /^([\d.]+)(?:-([^+]+))?/.exec(version);
    return { core: core.split("."), pre: pre?.split(".") ?? [] };
  });
  const order = (p, q) => {
    const [n, m] = [p, q].map((part) => /^\d+$/.test(part));
    if (n && m) return Number(p) - Number(q);
    if (n !== m) return n ? -1 : 1;
    return p < q ? -1 : p > q ? 1 : 0;
  };
  for (let i = 0; i < 3; i++) if (order(x.core[i], y.core[i])) return order(x.core[i], y.core[i]);
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++)
    if (order(x.pre[i], y.pre[i])) return order(x.pre[i], y.pre[i]);
  return x.pre.length - y.pre.length;
}

export function checkRelease(envelope, { id, version }, key = publicKey) {
  const release = authenticateExtension(envelope, key);
  if (release.id !== id || release.version !== version)
    throw Error("This release does not match " + id + " " + version + ".");
  return release;
}

// Every source folder is releasable. plugins.json only chooses what a first run enables.
export function sources(dir = join(root, "plugins")) {
  return readdirSync(dir)
    .filter((name) => existsSync(join(dir, name, "plugin.json")))
    .sort()
    .map((name) => source(name, dir));
}
export function source(id, dir = join(root, "plugins")) {
  if (!isId(id)) throw Error("Invalid extension ID.");
  const manifest = readManifest(join(dir, id));
  if (manifest.id !== id) throw Error("The manifest ID does not match the folder " + id + ".");
  return { dir: join(dir, id), manifest, id, version: manifest.version };
}

const archiveOf = (dir, { id, version }) => join(dir, id + "-" + version + ".t3ext");
const signatureOf = (dir, extension) => archiveOf(dir, extension) + ".sig.json";

export async function packExtensions({ dir, extensions }) {
  mkdirSync(dir, { recursive: true });
  for (const extension of extensions) {
    const bytes = await packExtension(extension.dir);
    writeFileSync(archiveOf(dir, extension), bytes);
    rmSync(signatureOf(dir, extension), { force: true });
  }
}

export function signPackage({ dir, extension, privateKey, key = publicKey }) {
  const archive = readFileSync(archiveOf(dir, extension));
  const envelope = signExtension(archive, extension, privateKey);
  // Catches a signing key that does not match the key shipped to clients.
  const release = checkRelease(envelope, extension, key);
  writeJSON(signatureOf(dir, extension), envelope);
  return release;
}

// Packing is deterministic, so different bytes under a published version mean a missing version bump.
export async function extensionPublished({ dir, feed, extension, key = publicKey }) {
  const saved = await feed.read(extensionPath(extension.id, extension.version) + "manifest.json");
  if (!saved) return null;
  const release = checkRelease(saved.value, extension, key);
  return { release, matches: release.sha256 === hash(archiveOf(dir, extension)) };
}

export async function publishExtension({ dir, feed, extension, key = publicKey }) {
  const archive = archiveOf(dir, extension);
  const manifest = signatureOf(dir, extension);
  const release = checkRelease(readJSON(manifest), extension, key);
  if (release.sha256 !== hash(archive)) throw Error("Unexpected artifact.");
  const saved = await extensionPublished({ dir, feed, extension, key });
  if (saved?.matches) return false;
  if (saved)
    throw Error(
      extension.id + " " + extension.version + " is already published with other contents.",
    );
  await feed.publish({
    base: extensionPath(extension.id, extension.version),
    archive,
    name: release.sha256 + ".t3ext",
    manifest,
    sha256: release.sha256,
    validate: (envelope) => checkRelease(envelope, extension, key),
  });
  return true;
}

const unsigned = (dir) => join(dir, "unsigned.json");
const index = (dir) => join(dir, "index.json");

// Reads the live catalog and records its ETag. Signing and publishing never fetch it again.
export async function prepareCatalog({ dir, artifacts, feed, extensions, key = publicKey }) {
  rmSync(unsigned(dir), { force: true });
  rmSync(index(dir), { force: true });
  const saved = await feed.read(catalogPath, catalogLimit);
  if (saved && !saved.etag) throw Error("The catalog has no ETag, so it cannot be updated safely.");
  const current = saved ? authenticateCatalog(saved.value, key) : { revision: 0, extensions: [] };
  const entries = new Map(current.extensions.map((entry) => [entry.id, entry]));
  let changed = false;
  for (const extension of extensions) {
    const { id, version, manifest } = extension;
    const listed = entries.get(id);
    if (listed && compareVersions(listed.version, version) >= 0) continue;
    const published = await extensionPublished({ dir: artifacts, feed, extension, key });
    if (!published) throw Error("Publish " + id + " " + version + " before listing it.");
    if (!published.matches)
      throw Error(id + " " + version + " is already published with other contents.");
    const { sha256, bytes } = published.release;
    const { name, trust, engines } = manifest;
    entries.set(id, { id, name, version, trust, engines, sha256, bytes });
    changed = true;
  }
  if (!changed) return null;
  const catalog = {
    format: 2,
    kind: "catalog",
    revision: current.revision + 1,
    extensions: [...entries.values()].sort((a, b) => (a.id < b.id ? -1 : 1)),
  };
  mkdirSync(dir, { recursive: true });
  writeJSON(unsigned(dir), { etag: saved?.etag ?? null, catalog });
  return catalog;
}

export function signCatalog({ dir, privateKey, key = publicKey }) {
  const envelope = seal(readJSON(unsigned(dir)).catalog, privateKey, key);
  authenticateCatalog(envelope, key);
  writeJSON(index(dir), envelope);
  if (statSync(index(dir)).size > catalogLimit) throw Error("The catalog exceeds 1 MiB.");
}

export async function publishCatalog({ dir, feed, key = publicKey }) {
  const { etag } = readJSON(unsigned(dir));
  const catalog = authenticateCatalog(readJSON(index(dir)), key);
  await feed.put(catalogPath, index(dir), etag ? { "If-Match": etag } : { "If-None-Match": "*" });
  const saved = await feed.read(catalogPath, catalogLimit);
  if (!saved || authenticateCatalog(saved.value, key).revision < catalog.revision)
    throw Error("Published catalog could not be verified.");
  return catalog;
}
