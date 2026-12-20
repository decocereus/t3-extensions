import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  downloadArchive,
  extractArchiveSafely,
  installFrontendDirectory,
  sha256File,
} from "./archive.mjs";
import { readState, resolvePaths, writeState } from "./paths.mjs";
import {
  detectT3Version,
  fetchRegistry,
  filterListings,
  findListing,
  isHttpUrl,
  isSlug,
  isVersionCompatible,
} from "./registry.mjs";
import { createSignedFrontendServer, loadOrCreateKey } from "./serve.mjs";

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

export async function runInfo({ slug, json = false, env = process.env, out = console.log }) {
  const paths = resolvePaths(env);
  const registry = await fetchRegistry(paths.registryUrl);
  const item = findListing(registry, slug);
  if (!item) throw new Error(`Listing "${slug}" was not found in ${paths.registryUrl}.`);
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
  const command =
    item.kind === "extension"
      ? `npx t3extensions add ${item.slug}`
      : `npx t3extensions use ${item.slug}`;
  out(`Install:     ${command}`);
  return item;
}

export async function runUse({
  target,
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
    if (!isHttpUrl(target) && NodeFS.existsSync(resolvedLocal)) {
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
    } else if (isHttpUrl(target)) {
      const ext = target.toLowerCase().endsWith(".zip") ? ".zip" : ".tar.gz";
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
    } else if (isSlug(target)) {
      const registry = await fetchRegistry(paths.registryUrl);
      const listing = findListing(registry, target);
      if (!listing) {
        throw new Error(`Listing "${target}" was not found in ${paths.registryUrl}.`);
      }
      if (listing.kind !== "frontend") {
        throw new Error(
          `"${target}" is an extension, not a standalone frontend. Run: npx t3extensions add ${target}`,
        );
      }
      const installedT3 = detectT3Version(env);
      if (installedT3 && !isVersionCompatible(listing.t3Versions, installedT3)) {
        warn(
          `Warning: your T3 Code version (${installedT3}) is outside ${listing.slug}'s tested versions (${listing.t3Versions.join(", ")}).`,
        );
      }
      const bundleUrl = listing.install?.url;
      if (!bundleUrl) {
        throw new Error(
          `${listing.slug} does not publish a direct download URL yet. Check ${listing.repo} for build instructions.`,
        );
      }
      const ext = bundleUrl.toLowerCase().endsWith(".zip") ? ".zip" : ".tar.gz";
      const downloaded = await downloadArchive(
        bundleUrl,
        NodePath.join(staging, "bundle" + ext),
        sha256 ?? listing.install?.sha256,
      );
      sourceDir = extractArchiveSafely(downloaded.file, NodePath.join(staging, "unpacked"));
      metadata = {
        slug: listing.slug,
        name: listing.name,
        source: bundleUrl,
        repo: listing.repo,
        sha256: downloaded.sha256,
        kind: "frontend",
      };
    } else {
      throw new Error(
        `Unrecognized target "${target}". Pass a registry slug (owner/name), an HTTPS archive URL, or a local build directory.`,
      );
    }

    const receipt = installFrontendDirectory(sourceDir, paths.activeDir, metadata);
    const state = readState(paths.stateFile);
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

export async function runAdd({ target, sha256, env = process.env, out = console.log }) {
  if (!target) throw new Error("Usage: t3ext add <slug | .t3ext-url | .t3ext-file>");
  const paths = resolvePaths(env);
  const staging = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3ext-pkg-"));
  try {
    let archivePath;
    let hash;
    let source;
    let listingSlug = null;

    const resolvedLocal = NodePath.resolve(target);
    if (!isHttpUrl(target) && NodeFS.existsSync(resolvedLocal)) {
      archivePath = resolvedLocal;
      hash = sha256File(resolvedLocal);
      if (sha256 && hash !== sha256.toLowerCase()) {
        throw new Error(`SHA-256 mismatch for ${resolvedLocal}.`);
      }
      source = resolvedLocal;
    } else if (isHttpUrl(target)) {
      const downloaded = await downloadArchive(
        target,
        NodePath.join(staging, "extension.t3ext"),
        sha256,
      );
      archivePath = downloaded.file;
      hash = downloaded.sha256;
      source = target;
    } else if (isSlug(target)) {
      const registry = await fetchRegistry(paths.registryUrl);
      const listing = findListing(registry, target);
      if (!listing) throw new Error(`Listing "${target}" was not found in ${paths.registryUrl}.`);
      if (listing.kind !== "extension") {
        throw new Error(
          `"${target}" is a standalone frontend, not an extension. Run: npx t3extensions use ${target}`,
        );
      }
      if (!listing.install?.url) {
        throw new Error(
          `${listing.slug} is bundled with the T3 Extensions shell or has no .t3ext archive URL yet. Run: npx t3extensions use t3extensions/shell`,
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
    } else {
      throw new Error(`Unrecognized extension target "${target}".`);
    }

    const unpacked = extractArchiveSafely(archivePath, NodePath.join(staging, "unpacked"));
    const manifestPath = NodePath.join(unpacked, "plugin.json");
    if (!NodeFS.existsSync(manifestPath)) {
      throw new Error("Extension package is missing plugin.json at its root.");
    }
    const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8"));
    if (!manifest.id || !manifest.version) {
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
  const summary = {
    home: paths.home,
    activeDir: paths.activeDir,
    registryUrl: paths.registryUrl,
    t3Version: installedT3,
    active: state.active,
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

export async function runServe({ port = 5733, env = process.env, out = console.log }) {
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
  out(`Serving active frontend at ${url}`);
  out(`Fingerprint: ${fingerprint}`);
  out("Paste this URL into T3 Code -> View -> Use Custom Frontend...");
  return { server, url, fingerprint };
}
