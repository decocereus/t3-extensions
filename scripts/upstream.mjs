import {
  assess,
  discardRelease,
  pendingFile as pending,
  previousFile as previous,
  readFailure,
  restoreRelease,
  stageRelease,
  switchRelease,
  switching,
  withLock,
  work,
} from "./companion.mjs";
import { readCurrent, releaseFor } from "./current.mjs";
import { configuredFeed, download, overlayId } from "./prebuilt.mjs";
import {
  existsSync,
  realpathSync,
  readdirSync,
  rmdirSync,
  lstatSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { compile } from "./compile.mjs";
import {
  installedVersion,
  promote,
  readJSON,
  receipt,
  resolveRelease,
  root,
  signature,
  verify,
  verifyHost,
  versionOf,
  writeJSON,
} from "./upstream-lib.mjs";

const output = join(root, "Frontend");
const connection = join(output, "studio-connect.json");
const pinFile = join(root, "integration/upstream.json");
const pinOf = ({ repo, tag, commit }) => ({ repo, tag, commit });
const samePin = (a, b) => JSON.stringify(a && pinOf(a)) === JSON.stringify(b && pinOf(b));
// Extensions are installed at runtime, so only the host patch and host UI invalidate a build.
function inputs() {
  return overlayId();
}
export function requireStopped() {
  if (existsSync(connection))
    throw Error("Stop the companion before rebuilding, or use upstream sync.");
}
function current() {
  if (!existsSync(output)) return null;
  if (!existsSync(join(output, receipt)))
    throw Error(
      "This older build has no integrity record. Keep a backup and install a managed build first.",
    );
  verify(output);
  return signature(output);
}
export function status() {
  const pinned = readJSON(pinFile);
  const saved = existsSync(pending) ? readJSON(pending) : null;
  // A build for another host or pin can no longer be applied, so it is not ready.
  const staged = saved?.inputs === inputs() && samePin(saved.base, pinned) ? saved : null;
  const last = existsSync(previous) ? readJSON(previous) : null;
  return {
    pin: pinned.tag,
    ready: staged?.pin.tag ?? null,
    build: staged?.build ?? null,
    // "release" replaces the companion too, so the companion restarts.
    kind: staged ? (staged.kind ?? "frontend") : null,
    hostVersion: staged?.hostVersion ?? null,
    rollback: last?.pin.tag ?? null,
    rollbackKind: last ? (last.kind ?? "frontend") : null,
    failure: readFailure(),
  };
}
function companionUrl() {
  const { url } = readJSON(connection);
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/$/.test(url))
    throw Error("Invalid companion connection.");
  return url;
}
async function idle() {
  if (!existsSync(connection)) return;
  const url = companionUrl();
  const response = await fetch(url + "health", {
    signal: AbortSignal.timeout(4000),
    redirect: "error",
  });
  if (!response.ok || (await response.json()).processing !== false)
    throw Error("Wait for imports, generation and exports to finish.");
}
function candidateFor(id) {
  if (!/^(stage|backup)-[a-zA-Z0-9]{6}$/.test(id)) throw Error("Invalid build identifier.");
  return join(work, id, "Frontend");
}
// Retain the previous build. Discard an older one only if it is still exactly as saved.
function discard(saved, kind) {
  if (!saved?.name?.startsWith(kind + "-")) return;
  if (saved.kind === "release") return discardRelease(saved);
  try {
    const path = candidateFor(saved.name);
    const directory = join(work, saved.name);
    if (
      !lstatSync(directory).isDirectory() ||
      !lstatSync(path).isDirectory() ||
      readdirSync(directory).length !== 1 ||
      existsSync(join(path, "studio-connect.json")) ||
      signature(path) !== saved.build
    )
      return;
    verify(path);
    rmSync(directory, { recursive: true });
  } catch {
    console.warn("Kept an older build in .updates for inspection.");
  }
}
// The entry that replaces this companion and its frontend together, if the feed has a newer one.
async function newerRelease(version, config) {
  const entry = releaseFor(await readCurrent(config), version);
  const found = assess(entry);
  if (found?.kind === "release") return entry;
  if (found?.kind === "manual")
    console.warn("A newer Tools package is available. Install it by hand to get later updates.");
  return null;
}
async function prepare(version, local, check, source) {
  const expected = current();
  const feed = local || source ? null : configuredFeed();
  const entry = feed && (await newerRelease(version, feed));
  if (entry) {
    console.log("Downloading the signed Tools release for", version);
    const old = existsSync(pending) ? readJSON(pending) : null;
    writeJSON(pending, await stageRelease(entry, feed));
    discard(old, "stage");
    return console.log("Ready", entry.tag);
  }
  const before = inputs();
  const pinned = readJSON(pinFile);
  const dir = mkdtempSync(join(work, "stage-"));
  const name = dir.slice(work.length + 1);
  const candidate = candidateFor(name);
  try {
    let pin;
    if (feed) {
      console.log("Downloading a signed build for", version);
      pin = await download(version, candidate, feed);
      if (!pin)
        throw Error(
          "No prebuilt release matches this T3 version and Tools host yet. Retry later or build with --source.",
        );
    } else {
      pin = local ? pinned : resolveRelease(version);
    }
    if (pin.tag === pinned.tag && pin.commit !== pinned.commit)
      throw Error("The pinned upstream tag moved. Inspect it first.");
    if (!feed) compile(pin, candidate, { check, fresh: !local });
    verifyHost(candidate, before);
    if (inputs() !== before || !samePin(readJSON(pinFile), pinned))
      throw Error("The Tools host or pin changed while building. Try again.");
    const old = existsSync(pending) ? readJSON(pending) : null;
    writeJSON(pending, {
      name,
      pin,
      base: pinOf(pinned),
      expected,
      inputs: before,
      build: signature(candidate),
    });
    if (old?.name !== name) discard(old, "stage");
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  console.log("Ready", readJSON(pending).pin.tag);
}
// Checks a staged or previous release and moves it into place. The companion must be stopped.
export function applyRelease(rollback, version) {
  const saved = readJSON(rollback ? previous : pending);
  if (saved.kind !== "release") throw Error("Prepare a Tools release first.");
  if (version && saved.pin.tag !== "v" + versionOf(version))
    throw Error("Prepare the matching desktop release first.");
  if (saved.inputs !== inputs()) throw Error("The Tools host changed. Prepare the update again.");
  switchRelease(saved);
}
// A running companion stops its own workers, switches and starts again.
async function askCompanion(rollback, { pin, build }) {
  const url = companionUrl();
  const response = await fetch(url + "upstream/" + (rollback ? "rollback" : "apply"), {
    method: "POST",
    body: JSON.stringify({ version: versionOf(pin.tag), build }),
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw Error((await response.json()).error);
  console.log("Restarting the companion…");
  for (let attempt = 0; attempt < 180; attempt++) {
    await delay(500);
    if (!existsSync(connection) || companionUrl() === url || switching()) continue;
    if (readFailure()) throw Error(readFailure());
    return console.log(rollback ? "Restored" : "Installed", pin.tag);
  }
  throw Error("The companion did not come back. Start it again to finish or undo the update.");
}
async function apply(rollback, desktop, explicit) {
  const marker = rollback ? previous : pending;
  if (!existsSync(marker))
    throw Error(rollback ? "No previous frontend saved." : "Prepare a frontend first.");
  const saved = readJSON(marker);
  if (saved.kind === "release") {
    applyRelease(rollback, desktop ?? explicit);
    return console.log("Switched to", saved.pin.tag + ". Start the companion to finish.");
  }
  const candidate = candidateFor(saved.name);
  const pin = pinOf(verify(candidate));
  function check() {
    if (signature(candidate) !== saved.build || JSON.stringify(pin) !== JSON.stringify(saved.pin))
      throw Error("The prepared build changed.");
    if (
      (explicit && versionOf(pin.tag) !== explicit) ||
      (desktop && versionOf(pin.tag) !== installedVersion(desktop))
    )
      throw Error("Prepare the matching desktop release first.");
    if (saved.inputs !== inputs())
      throw Error("The patch or Tools host changed. Prepare a new build.");
    if (!samePin(readJSON(pinFile), saved.base))
      throw Error("The upstream pin changed. Prepare a new build.");
  }
  check();
  if (current() !== saved.expected) throw Error("The active build changed. Prepare a new build.");
  await idle();
  const oldPin = readJSON(pinFile);
  const older = existsSync(previous) ? readJSON(previous) : null;
  if (saved.expected === null) {
    check();
    renameSync(candidate, output);
    try {
      writeJSON(pinFile, pin);
    } catch (error) {
      renameSync(output, candidate);
      throw error;
    }
  } else {
    const dir = mkdtempSync(join(work, "backup-"));
    const backup = join(dir, "Frontend");
    promote({
      candidate,
      output,
      backup,
      expected: saved.expected,
      check,
      finish: (current) => {
        try {
          writeJSON(pinFile, pin);
          writeJSON(previous, {
            name: dir.slice(work.length + 1),
            pin: pinOf(current),
            base: pin,
            expected: saved.build,
            inputs: inputs(),
            build: saved.expected,
          });
        } catch (error) {
          writeJSON(pinFile, oldPin);
          throw error;
        }
      },
    });
    console.log("Backup", backup);
    discard(older, "backup");
  }
  if (existsSync(pending)) {
    const stage = readJSON(pending);
    rmSync(pending);
    if (saved.expected === null) rmdirSync(join(work, saved.name));
    else discard(stage, "stage");
  }
  console.log("Installed", pin.tag, output);
}
export async function run(action = "status", args = []) {
  if (action === "status") {
    console.log(status());
    try {
      console.log("Desktop", installedVersion());
    } catch (e) {
      console.log(e.message);
    }
    return;
  }
  if (
    !["prepare", "apply", "rollback", "sync", "build", "check", "overlay", "recover"].includes(
      action,
    )
  )
    throw Error("Use status, prepare, apply, sync or rollback.");
  if (action === "recover") {
    if (!switching()) return console.log("No interrupted Tools update.");
    requireStopped();
    restoreRelease("The update was undone by hand.");
    return console.log("Restored the previous release. Start the companion.");
  }
  const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
  const rollback = action === "rollback";
  let remote = null;
  await withLock(async () => {
    const local = ["check", "build", "overlay"].includes(action);
    if (local) requireStopped();
    const requested = args.includes("--installed") ? versionOf(option("--installed")) : null;
    const explicit = args.includes("--version") ? versionOf(option("--version")) : null;
    if (explicit && requested) throw Error("Choose one desktop version.");
    if (action === "overlay") return compile(readJSON(pinFile), null, { prepareOnly: true });
    const desktop = local || rollback || explicit ? null : installedVersion(requested);
    if (action !== "apply" && !rollback) {
      await prepare(desktop ?? explicit, local, action !== "build", args.includes("--source"));
      if (action === "prepare") return;
    }
    if (args.includes("--build") && readJSON(pending).build !== option("--build"))
      throw Error("The prepared frontend changed.");
    const marker = rollback ? previous : pending;
    const saved = existsSync(marker) ? readJSON(marker) : null;
    if (saved?.kind === "release" && existsSync(connection)) {
      const version = desktop ?? explicit;
      if (version && saved.pin.tag !== "v" + version)
        throw Error("Prepare the matching desktop release first.");
      remote = saved;
    } else await apply(rollback, desktop, explicit);
  });
  // The companion takes the lock itself.
  if (remote) await askCompanion(rollback, remote);
}
if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    await run(process.argv[2], process.argv.slice(3));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
