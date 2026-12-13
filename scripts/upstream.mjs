import { configuredFeed, download, overlayId } from "./prebuilt.mjs";
import {
  existsSync,
  realpathSync,
  readdirSync,
  rmdirSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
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
const work = join(root, ".updates");
const pending = join(work, "pending.json");
const previous = join(work, "previous.json");
const lock = join(work, "lock");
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
  const staged = existsSync(pending) ? readJSON(pending) : null;
  return {
    pin: readJSON(pinFile).tag,
    ready: staged?.pin.tag ?? null,
    build: staged?.build ?? null,
    rollback: existsSync(previous) ? readJSON(previous).pin.tag : null,
  };
}
async function idle() {
  if (!existsSync(connection)) return;
  const { url } = readJSON(connection);
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/$/.test(url))
    throw Error("Invalid companion connection.");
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
async function prepare(version, local, check, source) {
  const expected = current();
  const before = inputs();
  const pinned = readJSON(pinFile);
  const dir = mkdtempSync(join(work, "stage-"));
  const name = dir.slice(work.length + 1);
  const candidate = candidateFor(name);
  try {
    const config = local || source ? null : configuredFeed();
    let pin;
    if (config) {
      console.log("Downloading a signed build for", version);
      pin = await download(version, candidate, config);
      if (!pin)
        throw Error(
          "No prebuilt release matches this T3 version and Tools host yet. Retry later or build with --source.",
        );
    } else {
      pin = local ? pinned : resolveRelease(version);
    }
    if (pin.tag === pinned.tag && pin.commit !== pinned.commit)
      throw Error("The pinned upstream tag moved. Inspect it first.");
    if (!config) compile(pin, candidate, { check, fresh: !local });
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
async function apply(rollback, desktop, explicit) {
  const marker = rollback ? previous : pending;
  if (!existsSync(marker))
    throw Error(rollback ? "No previous frontend saved." : "Prepare a frontend first.");
  const saved = readJSON(marker);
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
  if (!["prepare", "apply", "rollback", "sync", "build", "check", "overlay"].includes(action))
    throw Error("Use status, prepare, apply, sync or rollback.");
  mkdirSync(work, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx" });
  } catch {
    throw Error("Another build may be running. Check .updates/lock.");
  }
  try {
    const local = ["check", "build", "overlay"].includes(action);
    if (local) requireStopped();
    const requested = args.includes("--installed")
      ? versionOf(args[args.indexOf("--installed") + 1])
      : null;
    const explicit = args.includes("--version")
      ? versionOf(args[args.indexOf("--version") + 1])
      : null;
    if (explicit && requested) throw Error("Choose one desktop version.");
    if (action === "overlay") return compile(readJSON(pinFile), null, { prepareOnly: true });
    const desktop = local || action === "rollback" || explicit ? null : installedVersion(requested);
    if (action !== "apply" && action !== "rollback") {
      await prepare(desktop ?? explicit, local, action !== "build", args.includes("--source"));
      if (action === "prepare") return;
    }
    if (args.includes("--build") && readJSON(pending).build !== args[args.indexOf("--build") + 1])
      throw Error("The prepared frontend changed.");
    await apply(action === "rollback", desktop, explicit);
  } finally {
    rmSync(lock, { force: true });
  }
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
