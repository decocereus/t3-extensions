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
import { readConfig, readState, resolvePaths, writeConfig, writeState } from "./paths.mjs";
import {
  NAMESPACE_PATTERN,
  detectT3Version,
  detectT3Versions,
  fetchJsonSource,
  fetchRegistriesMap,
  fetchRegistry,
  filterListings,
  findListing,
  isHttpUrl,
  isManifestUrl,
  parseNamespaceRef,
  resolveNamespaceTemplate,
  selectBuildFor,
} from "./registry.mjs";

const pad = (text, width) => (text.length >= width ? text : text + " ".repeat(width - text.length));

function displayTitle(manifest) {
  return manifest.title ?? manifest.name ?? "Custom Frontend";
}

function checkManifestAvailability(manifest) {
  if (manifest.install?.type === "llms" && manifest.install?.url) {
    return `Hosted with its own agent guide: ${manifest.install.url}`;
  }
  if (!manifest.install?.url) {
    return `No downloadable archive published. See ${manifest.repo ?? "the author's repo"}.`;
  }
  if (!/^[a-f0-9]{64}$/.test(manifest.install.sha256 ?? "")) {
    return "No valid release checksum was published in the manifest.";
  }
  return null;
}

async function resolveTargetManifest(target, paths) {
  if (isManifestUrl(target)) {
    const manifest = await fetchJsonSource(target);
    if (!manifest || typeof manifest !== "object" || !manifest.install) {
      throw new Error(`Invalid frontend manifest at ${target}.`);
    }
    const name = manifest.name ?? "frontend";
    const owner = manifest.author?.handle?.replace(/^@/, "").toLowerCase() || "remote";
    return {
      manifest,
      manifestUrl: target,
      slug: `${owner}/${name}`,
      ref: target,
    };
  }

  const parsed = parseNamespaceRef(target);
  if (!parsed) {
    throw new Error(
      "Expected @owner/name, a t3extensions.com listing link, or an HTTPS t3frontend.json URL.",
    );
  }

  const localConfig = readConfig(paths.configFile);
  const registries = await fetchRegistriesMap(paths.registriesUrl, localConfig);
  const template = registries[parsed.namespace];
  if (typeof template === "string" && template.includes("{name}")) {
    const manifestUrl = resolveNamespaceTemplate(template, parsed.name);
    const manifest = await fetchJsonSource(manifestUrl);
    if (!manifest || typeof manifest !== "object" || !manifest.install) {
      throw new Error(`Invalid frontend manifest at ${manifestUrl}.`);
    }
    return {
      manifest,
      manifestUrl,
      slug: parsed.slug,
      ref: parsed.ref,
    };
  }

  // Fallback to indexed registry.json for pre-built entries
  const registry = await fetchRegistry(paths.registryUrl);
  const item = findListing(registry, parsed.slug);
  if (!item) {
    throw new Error(
      `Namespace "${parsed.namespace}" is not registered and "${parsed.slug}" was not found. Register it locally with: npx t3extensions registry add ${parsed.namespace} https://.../{name}.json`,
    );
  }
  return {
    manifest: item,
    manifestUrl: item.manifestUrl ?? null,
    slug: item.slug,
    ref: item.ref ?? parsed.ref,
  };
}

export async function runList({ query, json = false, env = process.env, out = console.log }) {
  const paths = resolvePaths(env);
  const registry = await fetchRegistry(paths.registryUrl);
  const items = filterListings(registry, { query });
  if (json) {
    out(JSON.stringify(items, null, 2));
    return items;
  }
  if (items.length === 0) {
    out("No frontends indexed yet. Install any manifest directly with `npx t3extensions install https://.../t3frontend.json` or register a namespace at https://t3extensions.com/submit.");
    return items;
  }
  const refWidth = Math.max(14, ...items.map((item) => (item.ref ?? item.slug).length)) + 2;
  out(`${pad("FRONTEND", refWidth)}DESCRIPTION`);
  for (const item of items) {
    out(`${pad(item.ref ?? `@${item.slug}`, refWidth)}${item.tagline}`);
  }
  return items;
}

export async function runInfo({ target, json = false, env = process.env, out = console.log }) {
  const paths = resolvePaths(env);
  const resolved = await resolveTargetManifest(target, paths);
  const item = resolved.manifest;
  const payload = { ...item, ref: resolved.ref, manifestUrl: resolved.manifestUrl };
  if (json) {
    out(JSON.stringify(payload, null, 2));
    return payload;
  }
  out(`${displayTitle(item)} (${resolved.ref})`);
  out(`Author:      ${item.author?.name ?? "Unknown"} (${item.author?.handle ?? ""})`);
  if (item.repo) out(`Repo:        ${item.repo}`);
  if (resolved.manifestUrl) out(`Manifest:    ${resolved.manifestUrl}`);
  if (item.t3Versions?.length) out(`T3 versions: ${item.t3Versions.join(", ")}`);
  if (item.tags?.length) out(`Tags:        ${item.tags.join(", ")}`);
  out("");
  out(item.description ?? item.tagline ?? "");
  out("");
  out(
    `Install:     ${checkManifestAvailability(item) ?? `npx t3extensions install ${resolved.ref}`}`,
  );
  return payload;
}

/** A version given with --t3-version, or what is installed. */
function installedVersions(t3Version, env) {
  return t3Version?.trim() ? [t3Version.trim()] : detectT3Versions(env);
}

export async function runInstall({
  target,
  sha256,
  t3Version,
  env = process.env,
  out = console.log,
  warn = console.error,
}) {
  if (!target) {
    throw new Error("Usage: t3ext install <@owner/name | https://.../t3frontend.json>");
  }
  const paths = resolvePaths(env);
  const resolved = await resolveTargetManifest(target, paths);
  const reason = checkManifestAvailability(resolved.manifest);
  if (reason) throw new Error(reason);
  return installFromManifest({ resolved, sha256, t3Version, paths, env, out, warn });
}

function warnAboutAccess(name, source, warn) {
  warn(
    `Warning: ${name} will be able to read your chats and run commands with your permissions. Only use it if you trust ${source}`,
  );
}

async function installFromManifest({ resolved, sha256, t3Version, paths, env, out, warn }) {
  const { manifest, manifestUrl, slug, ref } = resolved;
  warnAboutAccess(ref, manifest.repo ?? manifestUrl, warn);
  const staging = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3ext-stage-"));
  try {
    const selected = selectBuildFor(manifest, installedVersions(t3Version, env));
    if (selected.installed && selected.exact) {
      out(`Using the build for T3 Code ${selected.installed}. Pass --t3-version for another one.`);
    }
    if (!selected.compatible) {
      warn(
        `Warning: your T3 Code version (${selected.installed}) is outside ${ref}'s tested versions (${(manifest.t3Versions ?? []).join(", ")}).`,
      );
    }
    const bundleUrl = selected.url;
    const ext = new URL(bundleUrl).pathname.toLowerCase().endsWith(".zip") ? ".zip" : ".tar.gz";
    const downloaded = await downloadArchive(
      bundleUrl,
      NodePath.join(staging, "bundle" + ext),
      sha256 ?? selected.sha256,
    );
    const sourceDir = extractArchiveSafely(downloaded.file, NodePath.join(staging, "unpacked"));
    const metadata = {
      slug,
      ref,
      name: displayTitle(manifest),
      source: bundleUrl,
      manifestUrl,
      repo: manifest.repo ?? null,
      sha256: downloaded.sha256,
      t3Version: selected.matchedVersion,
    };
    return activateDirectory({ sourceDir, metadata, paths, out });
  } finally {
    NodeFS.rmSync(staging, { recursive: true, force: true });
  }
}

function activateDirectory({ sourceDir, metadata, paths, out }) {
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

  out(`Activated ${metadata.name} (${metadata.ref ?? metadata.slug}).`);
  out(`Frontend folder: ${paths.activeDir}`);
  out("");
  out("One-time T3 Code step:");
  out(`  View -> Use Custom Frontend... -> paste ${paths.activeDir} -> Trust and Use`);
  out("Future switches and updates reload T3 Code automatically.");
  return state.active;
}

export async function runUse({
  target,
  sha256,
  t3Version,
  env = process.env,
  out = console.log,
  warn = console.error,
}) {
  if (!target) throw new Error("Usage: t3ext use <@owner/name | manifest-url | archive-url | dir>");
  if (isManifestUrl(target) || parseNamespaceRef(target)) {
    return runInstall({ target, sha256, t3Version, env, out, warn });
  }
  const paths = resolvePaths(env);
  const staging = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3ext-stage-"));
  try {
    let sourceDir;
    let metadata;
    const resolvedLocal = NodePath.resolve(target);
    if (!isHttpUrl(target) && NodeFS.existsSync(resolvedLocal)) {
      const stat = NodeFS.statSync(resolvedLocal);
      if (stat.isDirectory()) {
        sourceDir = resolvedLocal;
      } else {
        if (sha256 && sha256File(resolvedLocal) !== sha256.toLowerCase()) {
          throw new Error(`SHA-256 mismatch for local archive ${resolvedLocal}.`);
        }
        sourceDir = extractArchiveSafely(resolvedLocal, staging);
      }
      metadata = {
        slug: `local/${NodePath.basename(resolvedLocal)}`,
        ref: resolvedLocal,
        name: NodePath.basename(resolvedLocal),
        source: resolvedLocal,
        manifestUrl: null,
      };
    } else if (isHttpUrl(target)) {
      warnAboutAccess("this frontend", target, warn);
      const ext = new URL(target).pathname.toLowerCase().endsWith(".zip") ? ".zip" : ".tar.gz";
      const downloaded = await downloadArchive(
        target,
        NodePath.join(staging, "bundle" + ext),
        sha256,
      );
      sourceDir = extractArchiveSafely(downloaded.file, NodePath.join(staging, "unpacked"));
      metadata = {
        slug: "url/" + downloaded.sha256.slice(0, 12),
        ref: target,
        name: new URL(target).hostname,
        source: target,
        manifestUrl: null,
        sha256: downloaded.sha256,
      };
    } else {
      throw new Error(
        `Unrecognized target "${target}". Pass @owner/name, an HTTPS t3frontend.json URL, an archive URL, or a local build directory.`,
      );
    }
    return activateDirectory({ sourceDir, metadata, paths, out });
  } finally {
    NodeFS.rmSync(staging, { recursive: true, force: true });
  }
}

export async function runUpdate({
  check = false,
  force = false,
  t3Version,
  json = false,
  env = process.env,
  out = console.log,
  warn = console.error,
}) {
  const paths = resolvePaths(env);
  const state = readState(paths.stateFile);
  const active = state.active;
  if (!active) {
    throw new Error("No active frontend to update. Run 'npx t3extensions install <target>' first.");
  }
  const updateTarget = active.manifestUrl || (parseNamespaceRef(active.ref ?? active.slug) ? (active.ref ?? active.slug) : null);
  if (!updateTarget) {
    throw new Error(
      `Active frontend "${active.name}" was installed from a raw folder or archive URL with no manifest to update from.`,
    );
  }
  const resolved = await resolveTargetManifest(updateTarget, paths);
  const reason = checkManifestAvailability(resolved.manifest);
  if (reason) throw new Error(reason);

  const selected = selectBuildFor(resolved.manifest, installedVersions(t3Version, env));

  if (selected.sha256 && active.sha256 && selected.sha256 === active.sha256) {
    const result = {
      ref: active.ref ?? active.slug,
      updated: false,
      upToDate: true,
      sha256: active.sha256,
      t3Version: selected.matchedVersion,
    };
    if (json) out(JSON.stringify(result, null, 2));
    else out(`${displayTitle(resolved.manifest)} (${active.ref ?? active.slug}) is already up to date.`);
    return result;
  }

  if (!selected.compatible && !force) {
    throw new Error(
      `Refusing to update ${active.ref ?? active.slug}: the published build targets T3 Code ${(resolved.manifest.t3Versions ?? []).join(", ")}, but your installed version is ${selected.installed}. Pass --force to install anyway.`,
    );
  }

  if (check) {
    const result = {
      ref: active.ref ?? active.slug,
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
      out(`Update available for ${displayTitle(resolved.manifest)} (${active.ref ?? active.slug}).`);
      out(`Run 'npx t3extensions update' to install (${selected.sha256?.slice(0, 12)}).`);
    }
    return result;
  }

  const next = await installFromManifest({
    resolved: { ...resolved, ref: active.ref ?? resolved.ref, slug: active.slug ?? resolved.slug },
    sha256: selected.sha256,
    t3Version,
    paths,
    env,
    out: json ? () => {} : out,
    warn,
  });
  const result = {
    ref: next.ref,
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
      ref: "previous",
      name: "Previous frontend",
    };
    const priorActive = state.active ?? null;
    state.active = { ...restored, fileCount };
    state.previous = priorActive;
    writeState(paths.stateFile, state);
    const result = { rolledBack: true, active: state.active, previous: state.previous };
    if (json) out(JSON.stringify(result, null, 2));
    else out(`Rolled back to ${state.active.name} (${state.active.ref ?? state.active.slug}). T3 Code will reload.`);
    return result;
  } finally {
    NodeFS.rmSync(swapStage, { recursive: true, force: true });
  }
}

export function runRegistry({ action, namespace, template, json = false, env = process.env, out = console.log }) {
  const paths = resolvePaths(env);
  const config = readConfig(paths.configFile);

  if (action === "list" || !action) {
    if (json) {
      out(JSON.stringify(config.registries, null, 2));
    } else {
      const entries = Object.entries(config.registries);
      if (entries.length === 0) {
        out("No custom local registries configured in ~/.t3-extensions/config.json.");
        out("Add one with: npx t3extensions registry add @team https://example.com/t3/{name}.json");
      } else {
        for (const [ns, url] of entries) {
          out(`${pad(ns, 20)}${url}`);
        }
      }
    }
    return config.registries;
  }

  if (action === "add") {
    if (!namespace || !NAMESPACE_PATTERN.test(namespace)) {
      throw new Error("Expected a namespace starting with @, such as @acme.");
    }
    if (!template || !isHttpUrl(template.replaceAll("{name}", "example")) || !template.includes("{name}") || !template.endsWith(".json")) {
      throw new Error("Expected a URL template containing {name} and ending in .json.");
    }
    config.registries[namespace] = template;
    writeConfig(paths.configFile, config);
    out(`Added ${namespace} -> ${template}`);
    return config.registries;
  }

  if (action === "remove") {
    if (!namespace || !config.registries[namespace]) {
      throw new Error(`Namespace "${namespace}" is not configured locally.`);
    }
    delete config.registries[namespace];
    writeConfig(paths.configFile, config);
    out(`Removed ${namespace}.`);
    return config.registries;
  }

  throw new Error('Usage: t3ext registry <list | add @ns https://.../{name}.json | remove @ns>');
}

export function runStatus({ json = false, env = process.env, out = console.log }) {
  const paths = resolvePaths(env);
  const state = readState(paths.stateFile);
  const config = readConfig(paths.configFile);
  const installedT3 = detectT3Version(env);
  const summary = {
    home: paths.home,
    activeDir: paths.activeDir,
    registriesUrl: paths.registriesUrl,
    localRegistries: config.registries,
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
  out(
    `Frontend:    ${state.active ? `${state.active.name} (${state.active.ref ?? state.active.slug})` : "none"}`,
  );
  if (state.active?.manifestUrl) {
    out(`Manifest:    ${state.active.manifestUrl}`);
  }
  if (state.previous) {
    out(`Rollback:    ${state.previous.name} (${state.previous.ref ?? state.previous.slug})`);
  }
  const customCount = Object.keys(config.registries).length;
  if (customCount > 0) {
    out(`Registries:  ${customCount} custom namespace(s) in config.json`);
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
