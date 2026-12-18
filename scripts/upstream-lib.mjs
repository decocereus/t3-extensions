import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Owned here so host builds never load the extension registry.
export const root = fileURLToPath(new URL("../", import.meta.url));
export const repo = "https://github.com/pingdotgg/t3code.git";
const versionPattern = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9]+(?:[.-][a-zA-Z0-9]+)*)?$/;
export function versionOf(input) {
  const version = String(input || "").replace(/^v/, "");
  if (!versionPattern.test(version))
    throw Error("Expected a T3 release version, such as 0.1.17-nightly.20261213.6145.");
  return version;
}

export function installedVersion(
  requested,
  read = (path) => {
    if (!existsSync(path)) return null;
    return execFileSync(
      "/usr/bin/plutil",
      ["-extract", "CFBundleShortVersionString", "raw", path],
      { encoding: "utf8" },
    ).trim();
  },
) {
  const versions = [
    ...new Set(
      ["T3 Code (Nightly)", "T3 Code"]
        .map((name) => read("/Applications/" + name + ".app/Contents/Info.plist"))
        .filter(Boolean)
        .map(versionOf),
    ),
  ];
  if (requested && versions.includes(versionOf(requested))) return versionOf(requested);
  if (!requested && versions.length === 1) return versions[0];
  throw Error(
    "Could not match a desktop installation. Use the exact About T3 Code version with --version.",
  );
}

export function resolveRelease(
  version,
  lookup = (tag) =>
    execFileSync(
      "git",
      ["ls-remote", "--tags", repo, "refs/tags/" + tag, "refs/tags/" + tag + "^{}"],
      {
        encoding: "utf8",
        timeout: 60000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      },
    ),
) {
  const tag = "v" + versionOf(version);
  const ref = "refs/tags/" + tag;
  const entries = new Map(
    lookup(tag)
      .trim()
      .split("\n")
      .map((row) => row.split(/\s+/).toReversed()),
  );
  const commit = entries.get(ref + "^{}") ?? entries.get(ref);
  if (!entries.has(ref) || !/^[a-f0-9]{40}$/.test(commit))
    throw Error("No matching T3 release tag for " + tag + ". Your current frontend is unchanged.");
  return { repo, tag, commit };
}

export function hash(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function inventory(dir, skip = new Set()) {
  const result = Object.create(null);
  function walk(relative) {
    for (const name of readdirSync(join(dir, relative)).sort()) {
      const key = relative ? relative + "/" + name : name;
      if (skip.has(key)) continue;
      const path = join(dir, key);
      const file = lstatSync(path);
      if (file.isDirectory()) walk(key);
      else if (file.isFile()) result[key] = hash(path);
      else throw Error("Unexpected link or special file in build: " + key);
    }
  }
  walk("");
  return result;
}
export const receipt = "extensions-release.json";
const skip = new Set(["studio-connect.json", ".DS_Store"]);
export function writeJSON(file, data) {
  const tmp = file + "." + process.pid + ".tmp";
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
  renameSync(tmp, file);
}
export function readJSON(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}
export function seal(dir, { repo, tag, commit }, hostDigest) {
  if (!/^[0-9a-f]{64}$/.test(hostDigest)) throw Error("Expected a host digest.");
  if (!existsSync(join(dir, "index.html")) || existsSync(join(dir, "studio-connect.json")))
    throw Error("Incomplete or running frontend.");
  const files = inventory(dir, new Set([receipt]));
  writeJSON(join(dir, receipt), {
    repo,
    tag,
    commit,
    format: 2,
    protocol: 2,
    hostDigest,
    files,
  });
}
export function verify(dir) {
  const { files, ...meta } = readJSON(join(dir, receipt));
  if (!files?.["index.html"] || meta.repo !== repo || !/^([0-9a-f]{40})$/.test(meta.commit))
    throw Error("Invalid frontend manifest.");
  // Receipts without a format predate v2. They stay readable so those builds can be backed up and restored.
  if (
    meta.format !== undefined &&
    (meta.format !== 2 || meta.protocol !== 2 || !/^[0-9a-f]{64}$/.test(meta.hostDigest))
  )
    throw Error("Unsupported frontend manifest.");
  versionOf(meta.tag);
  const actual = inventory(dir, new Set([...skip, receipt]));
  for (const key of new Set([...Object.keys(files), ...Object.keys(actual)])) {
    if (!Object.hasOwn(actual, key) || files[key] !== actual[key])
      throw Error(
        "Local changes detected in " +
          key +
          ". Keep this build and port the changes into the overlay first.",
      );
  }
  return meta;
}

export function verifyHost(dir, hostDigest) {
  const meta = verify(dir);
  if (meta.format !== 2 || meta.hostDigest !== hostDigest)
    throw Error("This frontend was built from a different Tools host.");
  return meta;
}

export function signature(dir) {
  return existsSync(dir) ? hash(join(dir, receipt)) : null;
}

function copyAsset(src, dst) {
  mkdirSync(dirname(dst), { recursive: true });
  const tmp = dst + ".t3-update-" + process.pid;
  cpSync(src, tmp, { errorOnExist: true, force: false });
  renameSync(tmp, dst);
}

// Keep Electron's watched directory, any external directory link, and the live connection.
// All chunks must be readable before the desktop watcher sees a new index.
export function replaceFiles(source, live, obsolete) {
  const incoming = readJSON(join(source, receipt)).files;
  for (const key of Object.keys(incoming)) {
    if (key !== "index.html") copyAsset(join(source, key), join(live, key));
  }
  copyAsset(join(source, receipt), join(live, receipt));
  for (const key of Object.keys(obsolete))
    if (!Object.hasOwn(incoming, key)) rmSync(join(live, key), { force: true });
  copyAsset(join(source, "index.html"), join(live, "index.html"));
}

export function promote({
  candidate,
  output,
  backup,
  expected,
  check = () => {},
  finish = () => {},
}) {
  const next = verify(candidate);
  const live = realpathSync(output);
  const current = verify(live);
  if (signature(live) !== expected)
    throw Error("The installed frontend changed. Prepare the update again.");
  if (existsSync(backup)) throw Error("Backup already exists.");
  check();
  mkdirSync(backup, { recursive: true });
  const prev = readJSON(join(live, receipt)).files;
  for (const key of [...Object.keys(prev), receipt]) copyAsset(join(live, key), join(backup, key));
  verify(backup);
  verify(live);
  check();
  try {
    replaceFiles(candidate, live, prev);
    verify(live);
    finish(current);
  } catch (error) {
    replaceFiles(backup, live, readJSON(join(candidate, receipt)).files);
    throw error;
  }
  return { current, next };
}
