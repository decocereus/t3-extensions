import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimers from "node:timers/promises";
import * as NodeURL from "node:url";
import {
  backupActiveToPrevious,
  downloadArchive,
  extractArchiveSafely,
  installFrontendDirectory,
  restorePreviousToActive,
  sha256File,
} from "./archive.mjs";
import { readState, resolvePaths, writeState } from "./paths.mjs";
import {
  detectT3Version,
  fetchRegistry,
  filterListings,
  findListing,
  isHttpUrl,
  directorySlug,
  isVersionCompatible,
  selectBuild,
} from "./registry.mjs";
import { createSignedFrontendServer, keyFingerprint, loadOrCreateKey } from "./serve.mjs";

const CLI_BIN = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../bin/t3ext.mjs",
);

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && typeof error === "object" && "code" in error && error.code === "EPERM");
  }
}

function readServerRecord(serverFile) {
  try {
    return JSON.parse(NodeFS.readFileSync(serverFile, "utf8"));
  } catch {
    return null;
  }
}

async function probeSignedServer(port) {
  const nonce = NodeCrypto.randomBytes(16).toString("hex");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/@t3code/desktop-frontend`, {
      headers: { "x-t3code-desktop-frontend": nonce },
      signal: controller.signal,
    });
    const ok =
      response.status === 200 &&
      Boolean(response.headers.get("x-t3code-frontend-key")) &&
      Boolean(response.headers.get("x-t3code-frontend-proof"));
    await response.body?.cancel().catch(() => {});
    return ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const pad = (text, width) => (text.length >= width ? text : text + " ".repeat(width - text.length));

export async function runList({ kind, query, json = false, env = process.env, out = console.log }) {
  const paths = resolvePaths(env);
  const registry = await fetchRegistry(paths.registryUrl);
  const items = filterListings(registry, { kind, query });
  if (json) {
    out(JSON.stringify(items, null, 2));
    return items;
  }
  if (items.length === 0) {
    out("No matching listings found.");
    return items;
  }
  const slugWidth = Math.max(12, ...items.map((item) => item.slug.length)) + 2;
  const kindWidth = 11;
  out(`${pad("SLUG", slugWidth)}${pad("KIND", kindWidth)}DESCRIPTION`);
  for (const item of items) {
    out(`${pad(item.slug, slugWidth)}${pad(item.kind, kindWidth)}${item.tagline}`);
  }
  return items;
}

async function lookup(target, paths) {
  const slug = directorySlug(target);
  if (!slug) throw new Error("Expected an owner/name slug or a t3extensions.com listing link.");
  const registry = await fetchRegistry(paths.registryUrl);
  const item = findListing(registry, slug);
  if (!item) throw new Error(`Listing "${slug}" was not found in ${paths.registryUrl}.`);
  return item;
}

function availability(item) {
  if (item.install?.type === "bundled")
    return "Bundled with Extensions Shell. Open Tools in the Shell.";
  if (!item.install?.url || item.install.type === "source") {
    return `Source build only. See ${item.repo} for build instructions.`;
  }
  if (!/^[a-f0-9]{64}$/.test(item.install.sha256 ?? ""))
    return "No valid release checksum was published.";
  return null;
}

export async function runInstall({ target, env = process.env, ...options }) {
  const listing = await lookup(target, resolvePaths(env));
  if (listing.kind !== "frontend" && listing.kind !== "extension")
    throw new Error("Unknown listing kind.");
  const run = listing.kind === "frontend" ? runUse : runAdd;
  return run({ ...options, target, listing, env });
}

export async function runInfo({ slug, json = false, env = process.env, out = console.log }) {
  const item = await lookup(slug, resolvePaths(env));
  if (json) {
    out(JSON.stringify(item, null, 2));
    return item;
  }
  out(`${item.name} (${item.slug})`);
  out(`Kind:        ${item.kind}`);
  out(`Trust:       ${item.trust}`);
  out(`Author:      ${item.author?.name ?? "Unknown"} (${item.author?.handle ?? ""})`);
  out(`Repo:        ${item.repo}`);
  if (item.t3Versions?.length) out(`T3 versions: ${item.t3Versions.join(", ")}`);
  if (item.tags?.length) out(`Tags:        ${item.tags.join(", ")}`);
  out("");
  out(item.description);
  out("");
  out(`Install:     ${availability(item) ?? `npx t3extensions install ${item.slug}`}`);
  return item;
}

export async function runUse({
  target,
  listing,
  sha256,
  env = process.env,
  out = console.log,
  warn = console.error,
}) {
  if (!target) throw new Error("Usage: t3ext use <slug | bundle-url | local-dir>");
  const paths = resolvePaths(env);
  const staging = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3ext-stage-"));
  try {
    let sourceDir;
    let metadata;

    const resolvedLocal = NodePath.resolve(target);
    if (!listing && !isHttpUrl(target) && NodeFS.existsSync(resolvedLocal)) {
      const stat = NodeFS.statSync(resolvedLocal);
      if (stat.isDirectory()) {
        sourceDir = resolvedLocal;
        metadata = {
          slug: `local/${NodePath.basename(resolvedLocal)}`,
          name: NodePath.basename(resolvedLocal),
          source: resolvedLocal,
          kind: "frontend",
        };
      } else {
        if (sha256 && sha256File(resolvedLocal) !== sha256.toLowerCase()) {
          throw new Error(`SHA-256 mismatch for local archive ${resolvedLocal}.`);
        }
        sourceDir = extractArchiveSafely(resolvedLocal, staging);
        metadata = {
          slug: `local/${NodePath.basename(resolvedLocal)}`,
          name: NodePath.basename(resolvedLocal),
          source: resolvedLocal,
          kind: "frontend",
        };
      }
    } else if (directorySlug(target)) {
      listing ??= await lookup(target, paths);
      const reason = availability(listing);
      if (reason) throw new Error(reason);
      if (listing.kind !== "frontend") {
        throw new Error(
          `"${target}" is an extension, not a standalone frontend. Run: npx t3extensions add ${target}`,
        );
      }
      const installedT3 = detectT3Version(env);
      const selected = selectBuild(listing, installedT3);
      if (installedT3 && !selected.exact && !isVersionCompatible(listing.t3Versions, installedT3)) {
        warn(
          `Warning: your T3 Code version (${installedT3}) is outside ${listing.slug}'s tested versions (${listing.t3Versions.join(", ")}).`,
        );
      }
      const bundleUrl = selected.url;
      const ext = new URL(bundleUrl).pathname.toLowerCase().endsWith(".zip") ? ".zip" : ".tar.gz";
      const downloaded = await downloadArchive(
        bundleUrl,
        NodePath.join(staging, "bundle" + ext),
        sha256 ?? selected.sha256,
      );
      sourceDir = extractArchiveSafely(downloaded.file, NodePath.join(staging, "unpacked"));
      metadata = {
        slug: listing.slug,
        name: listing.name,
        source: bundleUrl,
        repo: listing.repo,
        sha256: downloaded.sha256,
        t3Version: selected.matchedVersion,
        kind: "frontend",
      };
    } else if (isHttpUrl(target)) {
      const ext = new URL(target).pathname.toLowerCase().endsWith(".zip") ? ".zip" : ".tar.gz";
      const downloaded = await downloadArchive(
        target,
        NodePath.join(staging, "bundle" + ext),
        sha256,
      );
      sourceDir = extractArchiveSafely(downloaded.file, NodePath.join(staging, "unpacked"));
      metadata = {
        slug: "url/" + downloaded.sha256.slice(0, 12),
        name: new URL(target).hostname,
        source: target,
        sha256: downloaded.sha256,
        kind: "frontend",
      };
    } else {
      throw new Error(
        `Unrecognized target "${target}". Pass a registry slug (owner/name), an HTTPS archive URL, or a local build directory.`,
      );
    }

    const state = readState(paths.stateFile);
    if (state.active && backupActiveToPrevious(paths.activeDir, paths.previousDir)) {
      state.previous = state.active;
    }
    const receipt = installFrontendDirectory(sourceDir, paths.activeDir, metadata);
    state.active = {
      ...metadata,
      installedAt: receipt.installedAt,
      fileCount: Object.keys(receipt.files).length,
    };
    writeState(paths.stateFile, state);

    out(`Activated ${metadata.name} (${metadata.slug}).`);
    out(`Frontend folder: ${paths.activeDir}`);
    out("");
    out("One-time T3 Code setup:");
    out("  1. Open View -> Use Custom Frontend... in T3 Code");
    out(`  2. Paste ${paths.activeDir} and choose Trust and Use`);
    out("  3. Future 'npx t3extensions use <slug>' calls hot-swap T3 Code automatically.");
    return state.active;
  } finally {
    NodeFS.rmSync(staging, { recursive: true, force: true });
  }
}

export async function runAdd({ target, listing, sha256, env = process.env, out = console.log }) {
  if (!target) throw new Error("Usage: t3ext add <slug | .t3ext-url | .t3ext-file>");
  const paths = resolvePaths(env);
  const staging = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3ext-pkg-"));
  try {
    let archivePath;
    let hash;
    let source;
    let listingSlug = null;

    const resolvedLocal = NodePath.resolve(target);
    if (!listing && !isHttpUrl(target) && NodeFS.existsSync(resolvedLocal)) {
      archivePath = resolvedLocal;
      hash = sha256File(resolvedLocal);
      if (sha256 && hash !== sha256.toLowerCase()) {
        throw new Error(`SHA-256 mismatch for ${resolvedLocal}.`);
      }
      source = resolvedLocal;
    } else if (directorySlug(target)) {
      listing ??= await lookup(target, paths);
      const reason = availability(listing);
      if (reason) throw new Error(reason);
      if (listing.kind !== "extension") {
        throw new Error(
          `"${target}" is a standalone frontend, not an extension. Run: npx t3extensions use ${target}`,
        );
      }
      const downloaded = await downloadArchive(
        listing.install.url,
        NodePath.join(staging, "extension.t3ext"),
        sha256 ?? listing.install?.sha256,
      );
      archivePath = downloaded.file;
      hash = downloaded.sha256;
      source = listing.install.url;
      listingSlug = listing.slug;
    } else if (isHttpUrl(target)) {
      const downloaded = await downloadArchive(
        target,
        NodePath.join(staging, "extension.t3ext"),
        sha256,
      );
      archivePath = downloaded.file;
      hash = downloaded.sha256;
      source = target;
    } else {
      throw new Error(`Unrecognized extension target "${target}".`);
    }

    const unpacked = extractArchiveSafely(archivePath, NodePath.join(staging, "unpacked"));
    const manifestPath = NodePath.join(unpacked, "plugin.json");
    if (!NodeFS.existsSync(manifestPath)) {
      throw new Error("Extension package is missing plugin.json at its root.");
    }
    const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8"));
    if (
      typeof manifest.id !== "string" ||
      !/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/.test(manifest.id) ||
      typeof manifest.version !== "string" ||
      !/^[0-9][a-zA-Z0-9.+-]*$/.test(manifest.version)
    ) {
      throw new Error("Extension plugin.json must include id and version.");
    }

    const destDir = NodePath.join(paths.extensionsDir, manifest.id, manifest.version);
    NodeFS.rmSync(destDir, { recursive: true, force: true });
    NodeFS.mkdirSync(NodePath.dirname(destDir), { recursive: true, mode: 0o700 });
    NodeFS.cpSync(unpacked, destDir, { recursive: true });

    const state = readState(paths.stateFile);
    state.extensions[manifest.id] = {
      id: manifest.id,
      slug: listingSlug ?? manifest.id,
      name: manifest.name ?? manifest.id,
      version: manifest.version,
      trust: manifest.trust ?? "web",
      permissions: manifest.permissions ?? [],
      sha256: hash,
      source,
      path: destDir,
      installedAt: new Date().toISOString(),
    };
    writeState(paths.stateFile, state);

    out(
      `Installed extension ${manifest.name ?? manifest.id} (${manifest.id}@${manifest.version}).`,
    );
    out(`Trust:       ${manifest.trust ?? "web"}`);
    if (manifest.permissions?.length) {
      out(`Permissions: ${manifest.permissions.join(", ")}`);
    }
    out(`Stored at:   ${destDir}`);
    out(
      "In Extensions Shell, choose Extensions → Install local and paste this folder. Review permissions before enabling.",
    );
    return state.extensions[manifest.id];
  } finally {
    NodeFS.rmSync(staging, { recursive: true, force: true });
  }
}

export function runRemove({ id, env = process.env, out = console.log }) {
  if (!id) throw new Error("Usage: t3ext remove <extension-id>");
  const paths = resolvePaths(env);
  const state = readState(paths.stateFile);
  const entry =
    state.extensions[id] ?? Object.values(state.extensions).find((item) => item.slug === id);
  if (!entry) throw new Error(`Extension "${id}" is not installed.`);
  NodeFS.rmSync(NodePath.join(paths.extensionsDir, entry.id), { recursive: true, force: true });
  delete state.extensions[entry.id];
  writeState(paths.stateFile, state);
  out(`Removed extension ${entry.id}.`);
  return entry;
}

export function runStatus({ json = false, env = process.env, out = console.log }) {
  const paths = resolvePaths(env);
  const state = readState(paths.stateFile);
  const installedT3 = detectT3Version(env);
  const record = readServerRecord(paths.serverFile);
  const serverRunning = Boolean(record && isPidAlive(record.pid));
  const summary = {
    home: paths.home,
    activeDir: paths.activeDir,
    registryUrl: paths.registryUrl,
    t3Version: installedT3,
    active: state.active,
    previous: state.previous ?? null,
    server: serverRunning
      ? {
          running: true,
          pid: record.pid,
          port: record.port,
          url: record.url,
          fingerprint: record.fingerprint,
          autoUpdate: Boolean(record.autoUpdate),
        }
      : { running: false },
    extensions: Object.values(state.extensions),
  };
  if (json) {
    out(JSON.stringify(summary, null, 2));
    return summary;
  }
  out(`Home:        ${paths.home}`);
  out(`Active dir:  ${paths.activeDir}`);
  out(`T3 version:  ${installedT3 ?? "not detected"}`);
  out(`Frontend:    ${state.active ? `${state.active.name} (${state.active.slug})` : "none"}`);
  if (state.previous) {
    out(`Rollback:    ${state.previous.name} (${state.previous.slug})`);
  }
  if (serverRunning) {
    out(
      `Server:      ${record.url} (pid ${record.pid}${record.autoUpdate ? ", auto-update on" : ""})`,
    );
    out(`Fingerprint: ${record.fingerprint}`);
  } else {
    out("Server:      stopped");
  }
  const extensions = Object.values(state.extensions);
  if (extensions.length === 0) {
    out("Extensions:  none");
  } else {
    out("Extensions:");
    for (const ext of extensions) {
      out(`  - ${ext.id}@${ext.version} (${ext.trust})`);
    }
  }
  return summary;
}

export function runReset({ env = process.env, out = console.log }) {
  const paths = resolvePaths(env);
  NodeFS.rmSync(paths.activeDir, { recursive: true, force: true });
  const state = readState(paths.stateFile);
  state.active = null;
  writeState(paths.stateFile, state);
  out("Cleared active custom frontend.");
  out("Choose View -> Restore Bundled Frontend in T3 Code to return to the built-in UI.");
}

export async function runUpdate({
  check = false,
  force = false,
  json = false,
  env = process.env,
  out = console.log,
  warn = console.error,
}) {
  const paths = resolvePaths(env);
  const state = readState(paths.stateFile);
  const active = state.active;
  if (!active) {
    throw new Error(
      "No active custom frontend to update. Run 'npx t3extensions install <slug>' first.",
    );
  }
  const slug = directorySlug(active.slug);
  if (!slug) {
    throw new Error(
      `Active frontend "${active.slug}" was installed from a local folder or direct URL and has no registry entry to update from.`,
    );
  }
  const listing = await lookup(slug, paths);
  const reason = availability(listing);
  if (reason) throw new Error(reason);
  const installedT3 = detectT3Version(env);
  const selected = selectBuild(listing, installedT3);
  const compatible =
    !installedT3 || selected.exact || isVersionCompatible(listing.t3Versions, installedT3);

  if (selected.sha256 && active.sha256 && selected.sha256 === active.sha256) {
    const result = {
      slug,
      updated: false,
      upToDate: true,
      sha256: active.sha256,
      t3Version: selected.matchedVersion,
    };
    if (json) out(JSON.stringify(result, null, 2));
    else out(`${listing.name} (${slug}) is already up to date.`);
    return result;
  }

  if (!compatible && !force) {
    throw new Error(
      `Refusing to update ${slug}: the published build targets T3 Code ${listing.t3Versions.join(", ")}, but your installed version is ${installedT3}. Pass --force to install anyway.`,
    );
  }

  if (check) {
    const result = {
      slug,
      updated: false,
      upToDate: false,
      updateAvailable: true,
      currentSha256: active.sha256 ?? null,
      latestSha256: selected.sha256,
      url: selected.url,
      t3Version: selected.matchedVersion,
    };
    if (json) out(JSON.stringify(result, null, 2));
    else {
      out(`Update available for ${listing.name} (${slug}).`);
      out(`Run 'npx t3extensions update' to install (${selected.sha256?.slice(0, 12)}).`);
    }
    return result;
  }

  const next = await runUse({
    target: slug,
    listing,
    sha256: selected.sha256,
    env,
    out: json ? () => {} : out,
    warn,
  });
  const result = {
    slug,
    updated: true,
    upToDate: false,
    previousSha256: active.sha256 ?? null,
    sha256: next.sha256,
    t3Version: next.t3Version ?? null,
  };
  if (json) out(JSON.stringify(result, null, 2));
  else out("Previous frontend backed up. Run 'npx t3extensions rollback' to revert.");
  return result;
}

export function runRollback({ json = false, env = process.env, out = console.log }) {
  const paths = resolvePaths(env);
  const state = readState(paths.stateFile);
  if (!NodeFS.existsSync(NodePath.join(paths.previousDir, "index.html"))) {
    throw new Error("No previous frontend backup is available to roll back to.");
  }
  const swapStage = `${paths.previousDir}.swap.${process.pid}.${Date.now()}`;
  const hadActive = NodeFS.existsSync(NodePath.join(paths.activeDir, "index.html"));
  if (hadActive) {
    backupActiveToPrevious(paths.activeDir, swapStage);
  }
  try {
    const fileCount = restorePreviousToActive(paths.previousDir, paths.activeDir);
    if (hadActive) {
      NodeFS.rmSync(paths.previousDir, { recursive: true, force: true });
      NodeFS.renameSync(swapStage, paths.previousDir);
    } else {
      NodeFS.rmSync(paths.previousDir, { recursive: true, force: true });
    }
    const restored = state.previous ?? {
      slug: "previous/restored",
      name: "Previous frontend",
      kind: "frontend",
    };
    const priorActive = state.active ?? null;
    state.active = { ...restored, fileCount };
    state.previous = priorActive;
    writeState(paths.stateFile, state);
    const result = { rolledBack: true, active: state.active, previous: state.previous };
    if (json) out(JSON.stringify(result, null, 2));
    else out(`Rolled back to ${state.active.name} (${state.active.slug}). T3 Code will reload.`);
    return result;
  } finally {
    NodeFS.rmSync(swapStage, { recursive: true, force: true });
  }
}

export async function runServe({
  port = 5733,
  autoUpdate = false,
  checkIntervalMs,
  env = process.env,
  out = console.log,
  warn = console.error,
}) {
  const paths = resolvePaths(env);
  if (!NodeFS.existsSync(NodePath.join(paths.activeDir, "index.html"))) {
    throw new Error(
      `No active frontend found in ${paths.activeDir}. Run 'npx t3extensions use <slug>' first.`,
    );
  }
  const key = loadOrCreateKey(paths.keysDir);
  const { server, fingerprint } = createSignedFrontendServer({ directory: paths.activeDir, key });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  const url = `http://t3extensions.localhost:${actualPort}`;
  writeState(paths.serverFile, {
    pid: process.pid,
    port: actualPort,
    url,
    fingerprint,
    autoUpdate: Boolean(autoUpdate),
  });
  out(`Serving active frontend at ${url}`);
  out(`Fingerprint: ${fingerprint}`);
  if (autoUpdate) {
    const envInterval = env.T3EXT_UPDATE_INTERVAL_MS ? Number(env.T3EXT_UPDATE_INTERVAL_MS) : null;
    const intervalMs =
      checkIntervalMs ?? (envInterval && envInterval > 0 ? envInterval : 6 * 60 * 60 * 1000);
    let checking = false;
    const timer = setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        await runUpdate({ env, out, warn });
      } catch (cause) {
        warn(
          `Auto-update check skipped: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      } finally {
        checking = false;
      }
    }, intervalMs);
    timer.unref();
    server.on("close", () => clearInterval(timer));
    out(`Auto-update: enabled (interval ${Math.round(intervalMs / 1000)}s)`);
  }
  out("Paste this URL into T3 Code -> View -> Use Custom Frontend...");
  return { server, url, fingerprint, port: actualPort, autoUpdate: Boolean(autoUpdate) };
}

export async function runUp({
  port = 5733,
  autoUpdate = false,
  checkIntervalMs,
  json = false,
  env = process.env,
  out = console.log,
  warn = console.error,
}) {
  const paths = resolvePaths(env);
  if (!NodeFS.existsSync(NodePath.join(paths.activeDir, "index.html"))) {
    await runUse({
      target: "t3extensions/shell",
      env,
      out: json ? () => {} : out,
      warn,
    });
  }

  const existing = readServerRecord(paths.serverFile);
  if (
    existing &&
    isPidAlive(existing.pid) &&
    (port === 0 || existing.port === port) &&
    Boolean(existing.autoUpdate) === Boolean(autoUpdate) &&
    (await probeSignedServer(existing.port))
  ) {
    const state = readState(paths.stateFile);
    const result = { ...existing, active: state.active, alreadyRunning: true };
    if (json) {
      out(JSON.stringify(result, null, 2));
    } else {
      out(`URL:         ${existing.url}`);
      out(`Fingerprint: ${existing.fingerprint}`);
      if (state.active) out(`Active:      ${state.active.name} (${state.active.slug})`);
      if (existing.autoUpdate) out("Auto-update: enabled");
      out("Paste the URL into T3 Code -> View -> Use Custom Frontend -> Trust and Use.");
    }
    return result;
  }

  if (existing && isPidAlive(existing.pid)) {
    runDown({ env, out: () => {} });
    await NodeTimers.setTimeout(150);
  }

  const key = loadOrCreateKey(paths.keysDir);
  const expectedFingerprint = keyFingerprint(key);
  NodeFS.mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  NodeFS.rmSync(paths.serverFile, { force: true });
  const logFd = NodeFS.openSync(paths.logFile, "a", 0o600);
  const args = [CLI_BIN, "serve", "--port", String(port)];
  if (autoUpdate) args.push("--auto-update");
  const childEnv = checkIntervalMs
    ? { ...env, T3EXT_UPDATE_INTERVAL_MS: String(checkIntervalMs) }
    : env;
  let child;
  try {
    child = NodeChildProcess.spawn(process.execPath, args, {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: childEnv,
    });
  } finally {
    NodeFS.closeSync(logFd);
  }
  child.unref();

  let record = null;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await NodeTimers.setTimeout(100);
    if (!isPidAlive(child.pid)) break;
    const candidate = readServerRecord(paths.serverFile);
    if (candidate && candidate.pid === child.pid && (await probeSignedServer(candidate.port))) {
      record = candidate;
      break;
    }
  }

  if (!record) {
    if (isPidAlive(child.pid)) {
      try {
        process.kill(child.pid, "SIGTERM");
      } catch {
        // Ignore race if child already exited.
      }
    }
    const logTail = NodeFS.existsSync(paths.logFile)
      ? NodeFS.readFileSync(paths.logFile, "utf8").trim().split(/\r?\n/).slice(-5).join("\n")
      : "";
    throw new Error(
      `Could not start the local frontend server on port ${port}.${logTail ? `\n${logTail}` : ""}`,
    );
  }

  const state = readState(paths.stateFile);
  const result = {
    pid: record.pid,
    port: record.port,
    url: record.url,
    fingerprint: record.fingerprint ?? expectedFingerprint,
    autoUpdate: Boolean(record.autoUpdate),
    active: state.active,
    alreadyRunning: false,
  };
  if (json) {
    out(JSON.stringify(result, null, 2));
  } else {
    out(`URL:         ${result.url}`);
    out(`Fingerprint: ${result.fingerprint}`);
    if (state.active) out(`Active:      ${state.active.name} (${state.active.slug})`);
    if (result.autoUpdate) out("Auto-update: enabled");
    out("Paste the URL into T3 Code -> View -> Use Custom Frontend -> Trust and Use.");
  }
  return result;
}

export function runDown({ env = process.env, out = console.log }) {
  const paths = resolvePaths(env);
  const record = readServerRecord(paths.serverFile);
  let stopped = false;
  if (record && isPidAlive(record.pid)) {
    try {
      process.kill(record.pid, "SIGTERM");
      stopped = true;
    } catch {
      // Ignore if process already exited.
    }
  }
  NodeFS.rmSync(paths.serverFile, { force: true });
  out(
    stopped
      ? `Stopped local frontend server (pid ${record.pid}).`
      : "Local frontend server is not running.",
  );
  return { stopped, pid: record?.pid ?? null };
}
