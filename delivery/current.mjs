// Packs the companion and keeps the signed record of current releases.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { HOST_VERSION } from "../host/registry.mjs";
import { sealCompanion, trees } from "../scripts/companion.mjs";
import {
  authenticateCurrent,
  companionPath,
  currentLimit,
  currentPath,
  maxArchive,
} from "../scripts/current.mjs";
import { overlayId, publicKey } from "../scripts/prebuilt.mjs";
import { hash, readJSON, root, writeJSON } from "../scripts/upstream-lib.mjs";
import { seal } from "./feed.mjs";
import { publishedHost } from "./host.mjs";

// Older T3 versions stay available. The oldest entries go first when the record is full.
const KEEP = 64;
const skipped = new Set(["node_modules"]);

// `source` holds the committed files plus each plugin's built web/dist. The archive matches an
// installed package, with the launchers at its root, so it can also be unpacked by hand.
export function packCompanion({ source, archive, revision, builtAt, plugins }) {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), "t3-companion-"));
  const dir = join(temp, "Companion");
  const filter = (path) => !skipped.has(basename(path)) && !basename(path).startsWith(".");
  const copy = (from, to) =>
    cpSync(from, to, { recursive: true, filter, preserveTimestamps: true });
  try {
    mkdirSync(dir);
    for (const name of [...trees, "README.md", "package.json", "plugins.json"])
      if (existsSync(join(source, name))) copy(join(source, name), join(dir, name));
    for (const id of readdirSync(join(dir, "plugins")))
      if (plugins && !plugins.includes(id)) rmSync(join(dir, "plugins", id), { recursive: true });
      else if (!existsSync(join(dir, "plugins", id, "web/dist/index.html")))
        throw Error("Build " + id + " with npm run extensions:build before packing.");
    copy(join(source, "packaging/macos"), dir);
    writeFileSync(join(dir, "REVISION"), revision + "\n");
    const node = Number(/\d+/.exec(readJSON(join(dir, "package.json")).engines.node)[0]);
    const meta = sealCompanion(dir, { revision, builtAt, hostVersion: HOST_VERSION, node });
    mkdirSync(dirname(archive), { recursive: true });
    execFileSync("tar", ["-czf", archive, "-C", dir, "."], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    const bytes = statSync(archive).size;
    if (bytes > maxArchive) throw Error("The companion exceeds the Worker upload limit.");
    const { digest, overlay, hostVersion } = meta;
    const sha256 = hash(archive);
    return { overlay, companion: { revision, builtAt, digest, sha256, bytes, hostVersion, node } };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

// Packs this checkout for a first install by hand. Local edits are included, but not extensions
// that someone else put in plugins/.
export function packCheckout(archive) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  return packCompanion({
    source: root,
    archive,
    revision: git("rev-parse", "HEAD"),
    builtAt: Number(git("show", "-s", "--format=%ct", "HEAD")),
    plugins: git("ls-files", "--", "plugins/*/plugin.json")
      .split("\n")
      .map((path) => path.split("/")[1]),
  });
}

export async function requireCurrentSupport(feed) {
  if (!(await feed.serves(currentPath)))
    throw Error(
      "The release Worker does not serve current releases yet. Deploy delivery/worker.mjs first.",
    );
}

// Points one T3 version at a published frontend and the companion it was built from.
export async function publishCurrent({
  dir,
  feed,
  pin,
  packed,
  archive,
  privateKey,
  key = publicKey,
}) {
  const saved = await feed.read(currentPath, currentLimit);
  if (saved && !saved.etag)
    throw Error("The release record has no ETag, so it cannot be updated safely.");
  const current = saved ? authenticateCurrent(saved.value, key) : { revision: 0, releases: [] };
  const version = pin.tag.slice(1);
  const host = await publishedHost({ feed, version, key });
  if (!host || host.commit !== pin.commit)
    throw Error("Publish the host for " + version + " before its release record.");
  if (packed.overlay !== overlayId() || host.overlay !== packed.overlay)
    throw Error("The companion and the published host do not match.");
  const { companion, overlay } = packed;
  const listed = current.releases.find((entry) => entry.tag === pin.tag);
  if (
    listed?.companion.revision === companion.revision &&
    listed.overlay === overlay &&
    listed.sha256 === host.sha256
  )
    return null;
  if (current.releases.some((entry) => entry.companion.builtAt > companion.builtAt))
    throw Error("The feed already has a newer companion. Commit a new release on main.");

  // Two builds of one commit can differ in their compressed bytes. The first one stays.
  const same = current.releases.find((e) => e.companion.revision === companion.revision);
  if (!same) {
    if (hash(archive) !== companion.sha256) throw Error("Unexpected companion archive.");
    await feed.put(companionPath(companion.sha256), archive);
  }
  const entry = {
    tag: pin.tag,
    commit: pin.commit,
    overlay,
    sha256: host.sha256,
    bytes: host.bytes,
    companion: same?.companion ?? companion,
  };
  const releases = [entry, ...current.releases.filter((e) => e.tag !== pin.tag)].slice(0, KEEP);
  const next = { format: 2, kind: "current", revision: current.revision + 1, releases };
  const envelope = seal(next, privateKey, key);
  authenticateCurrent(envelope, key);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "index.json");
  rmSync(file, { force: true });
  writeJSON(file, envelope);
  await feed.put(currentPath, file, saved ? { "If-Match": saved.etag } : { "If-None-Match": "*" });
  const check = await feed.read(currentPath, currentLimit);
  if (!check || authenticateCurrent(check.value, key).revision < next.revision)
    throw Error("The published release record could not be verified.");
  return next;
}
