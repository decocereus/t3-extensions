// Release Tools from this Mac: npm run release:local [-- --publish]
// Builds run in a temporary copy of the committed source. Signing and publishing run from this checkout.
import { execFileSync, spawn } from "node:child_process";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { overlayId, publicKey, settings } from "../scripts/prebuilt.mjs";
import { hash, readJSON, resolveRelease, root, versionOf } from "../scripts/upstream-lib.mjs";
import {
  extensionPublished,
  prepareCatalog,
  publishCatalog,
  publishExtension,
  signCatalog,
  signPackage,
  sources,
} from "./extensions.mjs";
import { createFeed } from "./feed.mjs";
import { hostPublished, publishHost, signHost } from "./host.mjs";

const keychainItem = ["-s", "com.decocereus.t3-extensions.release.v2", "-a", "ed25519"];

// Returns HEAD, or throws unless it is a clean main that matches origin. `live` also asks the remote.
export function releaseRevision(cwd, live = false) {
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 60000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }).trim();
  if (git("branch", "--show-current") !== "main") throw Error("Release from the main branch.");
  // Untracked docs are not in the archive and no build reads them. Edits to tracked docs still count.
  const changes = git("status", "--porcelain", "--untracked-files=all").split("\n");
  if (changes.some((line) => line && !/^\?\? "?docs\//.test(line)))
    throw Error("Commit or remove local changes before releasing.");
  // Ignored files such as .DS_Store change the host digest without showing up in git status.
  if (git("status", "--porcelain", "--ignored", "--", "host/web"))
    throw Error("Remove ignored files from host/web before releasing.");
  const head = git("rev-parse", "HEAD");
  const remote = live
    ? git("ls-remote", "origin", "refs/heads/main").split(/\s/)[0]
    : git("rev-parse", "refs/remotes/origin/main");
  if (head !== remote) throw Error("HEAD does not match origin/main. Pull or push first.");
  return head;
}

// Builds run dependency and upstream code, so they get named variables instead of the whole shell.
export function buildEnv(env = process.env) {
  const names = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "TERM"];
  return {
    ...Object.fromEntries(names.filter((name) => env[name]).map((name) => [name, env[name]])),
    NODE_OPTIONS: "--max-old-space-size=6144",
  };
}

// Each command leads its own process group, so stopping a release also stops nested builds.
export function run(file, args, { cwd, signal }) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd,
      env: buildEnv(),
      stdio: ["ignore", "inherit", "inherit"],
      detached: true,
    });
    const stop = () => {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
    };
    signal?.addEventListener("abort", stop, { once: true });
    child.once("error", reject);
    child.once("close", (code) => {
      signal?.removeEventListener("abort", stop);
      if (signal?.aborted) reject(signal.reason);
      else if (code !== 0) reject(Error([file, ...args].join(" ") + " failed."));
      else resolve();
    });
  });
}

async function buildRelease({ cwd, version, signal }) {
  const options = { cwd, signal };
  await run("npm", ["run", "extensions:build"], options);
  await run("npm", ["test"], options);
  await run(process.execPath, ["delivery/release.mjs", "build", version], options);
  await run(process.execPath, ["delivery/release.mjs", "extension", "pack"], options);
}

const readKeychain = () =>
  execFileSync("/usr/bin/security", ["find-generic-password", ...keychainItem, "-w"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });

// Errors here never include the underlying cause, which could quote the secret.
export function signingKey(key = publicKey, read = readKeychain) {
  let privateKey;
  try {
    privateKey = createPrivateKey(Buffer.from(read().trim(), "base64"));
  } catch {
    throw Error("Could not read the release signing key from Keychain.");
  }
  if (!createPublicKey(privateKey).equals(createPublicKey(key)))
    throw Error("The Keychain signing key does not match integration/release-public.pem.");
  return privateKey;
}

export function publisherFeed({ file = settings, request } = {}) {
  const state = join(dirname(file), "publisher");
  let enrolled, origin, token;
  try {
    enrolled = readJSON(file).origin;
    ({ origin } = readJSON(join(state, "setup.json")));
    token = readJSON(join(state, "worker-secrets.json")).PUBLISH_TOKEN;
  } catch {
    throw Error("Could not read the release feed settings. Run delivery/setup.mjs first.");
  }
  if (!origin || origin !== enrolled)
    throw Error("The publisher origin does not match the feed enrolled on this Mac.");
  if (!/^[a-f0-9]{64}$/.test(token)) throw Error("Invalid publisher token.");
  return createFeed({ origin, token, request });
}

async function publishRelease({
  dist,
  extensions,
  pin,
  revision,
  feed,
  readKey,
  key,
  signal,
  log,
}) {
  const version = versionOf(pin.tag);
  const artifacts = join(dist, "extensions");
  const catalog = join(dist, "catalog");
  // Check every version first, so a missing version bump stops the release before any upload.
  const newHost = !(await hostPublished({ feed, version, key }));
  const missing = [];
  for (const extension of extensions) {
    const saved = await extensionPublished({ dir: artifacts, feed, extension, key });
    if (!saved) missing.push(extension);
    else if (!saved.matches)
      throw Error(
        `${extension.id} ${extension.version} is already published with other contents. Bump its version.`,
      );
  }
  signal?.throwIfAborted();
  const privateKey = readKey(key);
  if (newHost) signHost({ dir: dist, version, commit: pin.commit, revision, privateKey, key });
  for (const extension of missing) signPackage({ dir: artifacts, extension, privateKey, key });

  const uploaded = newHost && (await publishHost({ dir: dist, feed, version, key }));
  log(uploaded ? "Published host" : "Already published host", version);
  for (const extension of extensions) {
    signal?.throwIfAborted();
    const uploaded =
      missing.includes(extension) &&
      (await publishExtension({ dir: artifacts, feed, extension, key }));
    log(uploaded ? "Published" : "Already published", extension.id, extension.version);
  }
  signal?.throwIfAborted();
  if (await prepareCatalog({ dir: catalog, artifacts, feed, extensions, key })) {
    signCatalog({ dir: catalog, privateKey, key });
    log("Published catalog", (await publishCatalog({ dir: catalog, feed, key })).revision);
  } else log("The catalog is current.");
}

export async function localRelease({
  publish = false,
  cwd = root,
  key = publicKey,
  build = buildRelease,
  resolve = resolveRelease,
  openFeed = publisherFeed,
  readKey = signingKey,
  signal,
  log = console.log,
} = {}) {
  const revision = releaseRevision(cwd, publish);
  const pin = readJSON(join(cwd, "integration/upstream.json"));
  const version = versionOf(pin.tag);
  if (resolve(version).commit !== pin.commit)
    throw Error("The pinned upstream tag moved. Inspect it first.");
  // Build scripts compare their own path with import.meta.url, so resolve the /var symlink.
  const temp = mkdtempSync(join(realpathSync(tmpdir()), "t3-local-release-"));
  try {
    const source = join(temp, "source");
    const archive = join(temp, "source.tar");
    mkdirSync(source);
    execFileSync("git", ["archive", "--format=tar", "--output", archive, revision], { cwd });
    execFileSync("tar", ["-xf", archive, "-C", source]);
    // Read before any build code runs, and from the archive so ignored plugin folders stay out.
    const extensions = sources(join(source, "plugins"));
    await build({ cwd: source, version, signal });
    signal?.throwIfAborted();

    if (releaseRevision(cwd, publish) !== revision)
      throw Error("The checkout changed during the build.");
    const dist = join(source, "dist");
    const built = readJSON(join(dist, "pin.json"));
    if (built.tag !== pin.tag || built.commit !== pin.commit || built.hostDigest !== overlayId())
      throw Error("The built host does not match this checkout.");
    log("Checked host", version, hash(join(dist, "frontend.tgz")));
    for (const { id, version } of extensions)
      log("Checked", id, version, hash(join(dist, "extensions", `${id}-${version}.t3ext`)));
    if (!publish) {
      log("Dry run complete. Nothing was signed or published. Add -- --publish to release.");
      return;
    }
    const feed = openFeed();
    await publishRelease({ dist, extensions, pin, revision, feed, readKey, key, signal, log });
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const controller = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.once(name, () => controller.abort(Error("Release stopped.")));
  try {
    const { values } = parseArgs({ options: { publish: { type: "boolean", default: false } } });
    if (process.platform !== "darwin") throw Error("Local releases need macOS.");
    await localRelease({ ...values, signal: controller.signal });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
