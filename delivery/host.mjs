import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { authenticate, maxBytes, overlayId, publicKey, releasePath } from "../scripts/prebuilt.mjs";
import {
  hash,
  readJSON,
  resolveRelease,
  root,
  verifyHost,
  writeJSON,
} from "../scripts/upstream-lib.mjs";
import { seal } from "./feed.mjs";

const files = (dir) => ({
  archive: join(dir, "frontend.tgz"),
  manifest: join(dir, "manifest.json"),
  pin: join(dir, "pin.json"),
});

export async function buildHost({ dir, version }) {
  const { compile } = await import("../scripts/compile.mjs");
  const { archive, pin: pinFile } = files(dir);
  const pin = resolveRelease(version);
  const target = join(root, ".build", "release");
  if (existsSync(target) || existsSync(archive)) throw Error("Use a clean release checkout.");
  const hostDigest = overlayId();
  compile(pin, target, { fresh: true, check: true });
  verifyHost(target, hostDigest);
  if (existsSync(join(target, "studio-connect.json"))) throw Error("Live frontend refused.");
  mkdirSync(dir, { recursive: true });
  execFileSync("tar", ["-czf", archive, "-C", target, "."], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  writeJSON(pinFile, { ...pin, hostDigest });
  if (statSync(archive).size > maxBytes) throw Error("Release exceeds the Worker upload limit.");
}

export function signHost({ dir, version, commit, revision, privateKey, key = publicKey }) {
  const { archive, manifest, pin: pinFile } = files(dir);
  const pin = readJSON(pinFile);
  if (pin.tag !== "v" + version || pin.commit !== commit) throw Error("Upstream pin changed.");
  if (pin.hostDigest !== overlayId())
    throw Error("This archive was built from a different Tools host.");
  const release = {
    format: 2,
    kind: "host",
    protocol: 2,
    overlay: pin.hostDigest,
    tag: pin.tag,
    commit: pin.commit,
    sha256: hash(archive),
    bytes: statSync(archive).size,
    revision,
  };
  const envelope = seal(release, privateKey, key);
  authenticate(envelope, version, key);
  writeJSON(manifest, envelope);
  return release;
}

export async function publishedHost({ feed, version, key = publicKey }) {
  const saved = await feed.read(releasePath(version) + "manifest.json");
  return saved && authenticate(saved.value, version, key);
}
export const hostPublished = async (options) => (await publishedHost(options)) !== null;

// Upstream builds are not reproducible, so the first published host for a digest and version stays.
export async function publishHost({ dir, feed, version, key = publicKey }) {
  if (await hostPublished({ feed, version, key })) return false;
  const { archive, manifest } = files(dir);
  const release = authenticate(readJSON(manifest), version, key);
  if (release.sha256 !== hash(archive)) throw Error("Unexpected artifact.");
  await feed.publish({
    base: releasePath(version),
    archive,
    name: release.sha256 + ".tgz",
    manifest,
    sha256: release.sha256,
    validate: (envelope) => authenticate(envelope, version, key),
  });
  return true;
}
