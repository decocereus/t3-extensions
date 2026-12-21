import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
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
  directorySlug,
  fetchRegistry,
  filterListings,
  findListing,
  isHttpUrl,
  isVersionCompatible,
  selectBuild,
} from "./registry.mjs";

const pad = (text, width) => (text.length >= width ? text : text + " ".repeat(width - text.length));

export async function runList({ query, json = false, env = process.env, out = console.log }) {
  const paths = resolvePaths(env);
  const registry = await fetchRegistry(paths.registryUrl);
  const items = filterListings(registry, { query });
  if (json) {
    out(JSON.stringify(items, null, 2));
    return items;
  }
  if (items.length === 0) {
    out("No frontends listed yet. Submit one at https://t3extensions.com/submit.");
    return items;
  }
  const slugWidth = Math.max(12, ...items.map((item) => item.slug.length)) + 2;
  out(`${pad("SLUG", slugWidth)}DESCRIPTION`);
  for (const item of items) {
    out(`${pad(item.slug, slugWidth)}${item.tagline}`);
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
  if (item.install?.type === "llms" && item.install?.url) {
    return `Hosted with its own agent guide: ${item.install.url}`;
  }
  if (!item.install?.url) {
    return `No downloadable archive published. See ${item.repo}.`;
  }
  if (!/^[a-f0-9]{64}$/.test(item.install.sha256 ?? "")) {
    return "No valid release checksum was published.";
  }
  return null;
}

export async function runInstall({ target, env = process.env, ...options }) {
  const listing = await lookup(target, resolvePaths(env));
  return runUse({ ...options, target: listing.slug, listing, env });
}

export async function runInfo({ slug, json = false, env = process.env, out = console.log }) {
  const item = await lookup(slug, resolvePaths(env));
  if (json) {
    out(JSON.stringify(item, null, 2));
    return item;
  }
  out(`${item.name} (${item.slug})`);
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
        };
      }
    } else if (directorySlug(target)) {
      listing ??= await lookup(target, paths);
      const reason = availability(listing);
      if (reason) throw new Error(reason);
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
    out("One-time T3 Code step:");
    out(`  View -> Use Custom Frontend... -> paste ${paths.activeDir} -> Trust and Use`);
    out("Future switches and updates reload T3 Code automatically.");
    return state.active;
  } finally {
    NodeFS.rmSync(staging, { recursive: true, force: true });
  }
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
    throw new Error("No active frontend to update. Run 'npx t3extensions install <slug>' first.");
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

export function runStatus({ json = false, env = process.env, out = console.log }) {
  const paths = resolvePaths(env);
  const state = readState(paths.stateFile);
  const installedT3 = detectT3Version(env);
  const summary = {
    home: paths.home,
    activeDir: paths.activeDir,
    registryUrl: paths.registryUrl,
    t3Version: installedT3,
    active: state.active,
    previous: state.previous ?? null,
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
