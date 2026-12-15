// Updates a packaged companion and its frontend together.
//   stage    download both into .updates and start the new companion once on an empty library
//   switch   move whole folders while the companion is stopped, with a journal for recovery
//   confirm  the new companion answered, so keep the old release as the rollback
// A source checkout or a package without a receipt is never changed here.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { companionPath } from "./current.mjs";
import { client, download, overlayId, publicKey, unpack } from "./prebuilt.mjs";
import { moveBack, moveIn, switchPaths } from "./switch.mjs";
import {
  hash,
  promote,
  readJSON,
  receipt as frontendReceipt,
  replaceFiles,
  root,
  signature,
  verify,
  verifyHost,
  writeJSON,
} from "./upstream-lib.mjs";

export const companionReceipt = "companion-release.json";
export const work = join(root, ".updates");
export const pendingFile = join(work, "pending.json");
export const previousFile = join(work, "previous.json");
const pinPath = "integration/upstream.json";
const journalFile = join(work, "switch.json");
const failureFile = join(work, "failure.json");
const lockFile = join(work, "lock");
const recoverFile = join(work, "recover.mjs");
const frontend = join(root, "Frontend");
const MAX_STARTS = 3;

// Everything a package may own. Frontend, runtime, licenses and .updates are never replaced.
export const trees = [
  "delivery",
  "docs",
  "host",
  "integration",
  "packages",
  "packaging",
  "plugins",
  "scripts",
];
const reserved = new Set(["frontend", "runtime", "licenses"]);
const ignored = (name) => name.startsWith(".") || name === "node_modules";
const safePart = (part) => /^[A-Za-z0-9_$@()+ -][A-Za-z0-9_$@()+. -]*$/.test(part);

export function unitOf(path) {
  const parts = path.split("/");
  if (!parts.every(safePart)) throw Error("Invalid companion path: " + path);
  if (parts.length === 1) {
    if (reserved.has(path.toLowerCase()) || trees.includes(path.toLowerCase()))
      throw Error("Invalid companion path: " + path);
    return path;
  }
  if (!trees.includes(parts[0])) throw Error("Invalid companion path: " + path);
  if (parts[0] !== "plugins") return parts[0];
  if (parts.length === 2) throw Error("Invalid companion path: " + path);
  return "plugins/" + parts[1];
}

function listFiles(dir, unit, found = {}) {
  const path = join(dir, unit);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return found;
  if (stat.isDirectory()) {
    for (const name of readdirSync(path).sort())
      if (!ignored(name)) listFiles(dir, unit + "/" + name, found);
  } else if (stat.isFile()) found[unit] = hash(path);
  else throw Error("Unexpected link or special file: " + unit);
  return found;
}

// The desktop pin changes with each frontend, so the receipt leaves it out.
export function sealCompanion(dir, { revision, builtAt, hostVersion, node }) {
  const names = readdirSync(dir).filter((name) => !ignored(name) && name !== companionReceipt);
  const files = {};
  for (const name of names.sort()) listFiles(dir, name, files);
  delete files[pinPath];
  for (const path of Object.keys(files)) unitOf(path);
  const overlay = overlayId(dir);
  const meta = { format: 2, kind: "companion", revision, builtAt, hostVersion, node, overlay };
  rmSync(join(dir, companionReceipt), { force: true });
  writeJSON(join(dir, companionReceipt), { ...meta, files });
  return verifyCompanion(dir);
}

const companionDigest = (dir) => hash(join(dir, companionReceipt));
const unitsOf = (files) => [...new Set([companionReceipt, ...Object.keys(files).map(unitOf)])];

export function verifyCompanion(dir) {
  const meta = readJSON(join(dir, companionReceipt));
  if (
    meta?.format !== 2 ||
    meta.kind !== "companion" ||
    !/^[a-f0-9]{40}$/.test(meta.revision) ||
    !Number.isSafeInteger(meta.builtAt) ||
    !meta.files?.["host/server.mjs"] ||
    !meta.files["scripts/upstream.mjs"]
  )
    throw Error("Invalid companion receipt.");
  const actual = {};
  for (const unit of unitsOf(meta.files))
    if (unit !== companionReceipt) listFiles(dir, unit, actual);
  delete actual[pinPath];
  for (const path of new Set([...Object.keys(meta.files), ...Object.keys(actual)]))
    if (meta.files[path] !== actual[path])
      throw Error(
        "Local changes detected in " + path + ". Keep a copy and restore the original file first.",
      );
  if (overlayId(dir) !== meta.overlay) throw Error("The companion does not match its frontend.");
  return { ...meta, digest: companionDigest(dir), units: unitsOf(meta.files) };
}

// What is installed, without hashing every file. `managed` is false where updates stay manual.
export function installedCompanion() {
  const source = existsSync(join(root, ".git"));
  const file = join(root, companionReceipt);
  if (source || !existsSync(file)) return { managed: false, source };
  const { revision, builtAt } = readJSON(file);
  return { managed: true, source, revision, builtAt, digest: companionDigest(root) };
}
function activeFrontend() {
  const file = join(frontend, frontendReceipt);
  return existsSync(file) ? readJSON(file) : null;
}

// Compares one signed entry with this installation. Null means there is nothing to offer.
export function assess(entry, local = installedCompanion(), active = activeFrontend()) {
  if (!entry || local.source) return null;
  const { companion, overlay, tag } = entry;
  const { revision, builtAt } = companion;
  const about = { revision, builtAt };
  if (!local.managed) return active?.hostDigest === overlay ? null : { ...about, kind: "manual" };
  if (local.digest === companion.digest)
    return active?.tag === tag && active.hostDigest === overlay
      ? null
      : { ...about, kind: "frontend" };
  // Commit times only move forward on the release branch, so this also refuses a downgrade.
  if (builtAt <= local.builtAt) return null;
  const needsNode = Number(process.versions.node.split(".")[0]) < companion.node;
  return { ...about, kind: needsNode ? "manual" : "release" };
}

export function withLock(run) {
  mkdirSync(work, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(lockFile, String(process.pid), { flag: "wx" });
  } catch {
    throw Error("Another build may be running. Check .updates/lock.");
  }
  const release = () => rmSync(lockFile, { force: true });
  let result;
  try {
    result = run();
  } catch (error) {
    release();
    throw error;
  }
  if (!(result instanceof Promise)) {
    release();
    return result;
  }
  return result.finally(release);
}

const folderOf = (name) => {
  if (!/^(stage|backup)-[a-zA-Z0-9]{6}$/.test(name)) throw Error("Invalid build identifier.");
  return join(work, name);
};
export const discardRelease = (saved) =>
  rmSync(folderOf(saved.name), { recursive: true, force: true });
const pinOf = ({ repo, tag, commit }) => ({ repo, tag, commit });
const buildId = (saved) =>
  createHash("sha256")
    .update(JSON.stringify([saved.companion, saved.pin, saved.overlay, saved.frontend]))
    .digest("hex");

// Starts the candidate on an empty library, so a release that cannot start is never installed.
export function preflight(dir) {
  const env = { ...process.env };
  delete env.T3_EXTENSIONS_STORE;
  const { status, stderr } = spawnSync(
    process.execPath,
    ["--experimental-strip-types", join(dir, "host/server.mjs"), "--preflight"],
    { cwd: dir, env, encoding: "utf8", timeout: 60000 },
  );
  if (status !== 0) {
    const reason = stderr?.trim().split("\n").at(-1) || "It did not become ready.";
    throw Error("The new companion failed its start check. Nothing was changed. " + reason);
  }
}

export async function stageRelease(
  entry,
  config,
  { request = fetch, key = publicKey, check = preflight } = {},
) {
  const local = verifyCompanion(root);
  const active = activeFrontend();
  if (existsSync(frontend)) verify(frontend);
  const dir = mkdtempSync(join(work, "stage-"));
  try {
    const { companion } = entry;
    const staged = join(dir, "Companion");
    const response = await client(config, request)(companionPath(companion.sha256), 180000);
    await unpack(response, companion, staged);
    const meta = verifyCompanion(staged);
    if (
      meta.digest !== companion.digest ||
      meta.overlay !== entry.overlay ||
      ["revision", "builtAt", "hostVersion", "node"].some((name) => meta[name] !== companion[name])
    )
      throw Error("The companion does not match its signed release.");
    const needed = active?.tag !== entry.tag || active.hostDigest !== entry.overlay;
    const pin = { repo: readJSON(join(root, pinPath)).repo, tag: entry.tag, commit: entry.commit };
    if (needed) {
      const { overlay, sha256 } = entry;
      const build = join(dir, "Frontend");
      const version = entry.tag.slice(1);
      const found = await download(version, build, config, request, key, { overlay, sha256 });
      if (!found) throw Error("The frontend for this release is not available yet.");
      if (found.commit !== entry.commit) throw Error("The frontend was built from another tag.");
    }
    writeJSON(join(staged, pinPath), pin);
    check(staged);
    const saved = {
      kind: "release",
      name: dir.slice(work.length + 1),
      pin,
      base: pinOf(readJSON(join(root, pinPath))),
      inputs: overlayId(),
      overlay: entry.overlay,
      companion: meta.digest,
      hostVersion: meta.hostVersion,
      installed: local.digest,
      expected: signature(frontend),
      frontend: needed ? signature(join(dir, "Frontend")) : null,
    };
    return { ...saved, build: buildId(saved) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// Call only while no companion runs from this folder, and while holding the lock.
export function switchRelease(saved) {
  if (existsSync(journalFile)) throw Error("Finish or undo the interrupted Tools update first.");
  const dir = folderOf(saved.name);
  const staged = join(dir, "Companion");
  const next = verifyCompanion(staged);
  const current = verifyCompanion(root);
  if (next.digest !== saved.companion || buildId(saved) !== saved.build)
    throw Error("The prepared release changed. Prepare it again.");
  if (current.digest !== saved.installed || signature(frontend) !== saved.expected)
    throw Error("The installed release changed. Prepare the update again.");
  const base = pinOf(readJSON(join(root, pinPath)));
  if (JSON.stringify(base) !== JSON.stringify(saved.base))
    throw Error("The upstream pin changed. Prepare the update again.");
  if (saved.frontend) {
    verifyHost(join(dir, "Frontend"), saved.overlay);
    if (signature(join(dir, "Frontend")) !== saved.frontend)
      throw Error("The prepared frontend changed. Prepare it again.");
    if (saved.expected) verify(frontend);
  }
  const units = [...new Set([...current.units, ...next.units])].map((name) => ({
    name,
    had: current.units.includes(name),
    has: next.units.includes(name),
  }));
  for (const { name, had } of units)
    if (!had && existsSync(join(root, name)))
      throw Error("Move " + name + " out of the Tools folder first. This release adds that name.");

  const backup = mkdtempSync(join(work, "backup-")).slice(work.length + 1);
  const journal = { format: 1, phase: "switching", name: saved.name, backup, units, starts: 0 };
  cpSync(join(root, "scripts/switch.mjs"), recoverFile);
  journal.previous = {
    kind: "release",
    name: backup,
    pin: base,
    base: saved.pin,
    inputs: saved.overlay,
    overlay: current.overlay,
    companion: current.digest,
    hostVersion: current.hostVersion,
    installed: next.digest,
    expected: saved.frontend ?? saved.expected,
    frontend: saved.frontend ? saved.expected : null,
  };
  journal.previous.build = buildId(journal.previous);
  writeJSON(journalFile, journal);
  try {
    moveIn(switchPaths(root, journal));
    // Last, because T3 reloads its windows when the frontend's index changes.
    if (saved.frontend)
      promote({
        candidate: join(dir, "Frontend"),
        output: frontend,
        backup: join(folderOf(backup), "Frontend"),
        expected: saved.expected,
      });
    writeJSON(journalFile, { ...journal, phase: "confirm" });
  } catch (error) {
    restoreRelease(error.message);
    throw error;
  }
}

function clearPartialCopies(dir) {
  for (const name of readdirSync(dir, { recursive: true }))
    if (/\.t3-update-\d+$/.test(name)) rmSync(join(dir, name), { force: true });
}

// Puts both halves of the previous release back. Safe to repeat after another interruption.
export function restoreRelease(reason) {
  const journal = readJSON(journalFile);
  moveBack(switchPaths(root, journal));
  const saved = join(folderOf(journal.backup), "Frontend");
  let complete = false;
  try {
    verify(saved);
    complete = true;
  } catch {
    // The frontend is copied to the backup before it changes, so it is still the old one.
  }
  if (complete) {
    clearPartialCopies(frontend);
    const candidate = join(folderOf(journal.name), "Frontend", frontendReceipt);
    replaceFiles(saved, frontend, readJSON(candidate).files);
    verify(frontend);
  }
  writeJSON(failureFile, { error: reason, at: Date.now() });
  if (journal.phase === "confirm") {
    // The download failed to start, so do not offer it as ready again.
    if (journal.name.startsWith("stage-")) {
      rmSync(pendingFile, { force: true });
      rmSync(folderOf(journal.name), { recursive: true, force: true });
    }
  }
  rmSync(journalFile);
  rmSync(recoverFile, { force: true });
  rmSync(folderOf(journal.backup), { recursive: true, force: true });
  // Left behind when the process that ran the switch stopped halfway.
  if (journal.phase === "switching") rmSync(lockFile, { force: true });
}

// A switch takes seconds, so an older lock belongs to a process that died or a reused process ID.
function lockHeld() {
  const modified = statSync(lockFile, { throwIfNoEntry: false })?.mtimeMs;
  if (!modified || Date.now() - modified > 120_000) return false;
  try {
    process.kill(Number(readFileSync(lockFile, "utf8")), 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// Runs before the companion opens anything. Returns true when the caller must start again.
export function resumeSwitch() {
  if (!existsSync(journalFile)) return false;
  const journal = readJSON(journalFile);
  if (journal.phase === "confirm" && journal.starts < MAX_STARTS) {
    writeJSON(journalFile, { ...journal, starts: journal.starts + 1 });
    return false;
  }
  if (journal.phase === "switching" && lockHeld())
    throw Error("Tools is installing an update. Try again in a moment.");
  restoreRelease(
    journal.phase === "confirm"
      ? "The new release could not start, so the previous one was restored."
      : "The update was interrupted, so the previous release was restored.",
  );
  return true;
}
export const switching = () => existsSync(journalFile);

// The new companion is ready, so the old release becomes the rollback.
export function confirmSwitch() {
  if (!existsSync(journalFile)) return;
  const { name, previous } = readJSON(journalFile);
  const older = existsSync(previousFile) ? readJSON(previousFile) : null;
  writeJSON(previousFile, previous);
  rmSync(pendingFile, { force: true });
  rmSync(journalFile);
  rmSync(recoverFile, { force: true });
  rmSync(failureFile, { force: true });
  rmSync(folderOf(name), { recursive: true, force: true });
  // Keep an older frontend backup that someone edited.
  if (older && older.name !== name) {
    const folder = folderOf(older.name);
    if (older.kind === "release" || signature(join(folder, "Frontend")) === older.build)
      rmSync(folder, { recursive: true, force: true });
  }
  console.log("Updated Tools for T3 Code", previous.base.tag);
}

export const readFailure = () => (existsSync(failureFile) ? readJSON(failureFile).error : "");
export function recordFailure(error) {
  mkdirSync(work, { recursive: true, mode: 0o700 });
  if (error) writeJSON(failureFile, { error, at: Date.now() });
  else rmSync(failureFile, { force: true });
}
