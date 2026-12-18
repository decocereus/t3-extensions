import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve as absolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  ExtensionError,
  checkRegistry,
  isId,
  isVersion,
  readManifest,
  regularFile,
  root as repository,
  supportsHost,
  validateFiles,
} from "./registry.mjs";
import {
  authenticateExtension,
  copyArchive,
  extractExtension,
  packExtension,
  readEnvelope,
  treeDigest,
} from "./package.mjs";
import { downloadExtension, releaseKey } from "./catalog.mjs";

// Extensions maintained in this repository. Their native code ships with the host.
const SHIPPED = new Set(["studio", "clips"]);
const HASH = /^[a-f0-9]{64}$/;
const KEY_LIMIT = 128;
const VALUE_LIMIT = 16 * 1024;
const STORAGE_LIMIT = 256 * 1024;

export function defaultStoreDir(env = process.env) {
  return absolute(
    env.T3_EXTENSIONS_STORE ||
      join(homedir(), "Library", "Application Support", "T3 Extensions", "extensions"),
  );
}

export function isAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function atomicWrite(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = openSync(temp, "wx", 0o600);
    try {
      writeFileSync(handle, JSON.stringify(value, null, 2) + "\n");
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}
function readJSON(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}
const names = (dir) => {
  try {
    return readdirSync(dir).sort();
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
};
const fileStamp = (file) => {
  const info = statSync(file, { bigint: true, throwIfNoEntry: false });
  return info ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` : null;
};
const missing = (id) =>
  new ExtensionError(`The extension "${id}" is not installed.`, "NOT_FOUND", 404);

export function createStore({
  root = repository,
  storeDir = defaultStoreDir(),
  enabled,
  key,
  catalog = downloadExtension,
  readOnly = false,
  lockTimeout = 10_000,
} = {}) {
  root = absolute(root);
  storeDir = absolute(storeDir);
  const at = (...parts) => join(storeDir, ...parts);
  const stateFile = at("state.json");
  const versionDir = (id, version) => at("installed", id, version);
  const receiptFile = (id, version) => at("receipts", id, version + ".json");
  const publicKey = () => key ?? releaseKey(root);

  // Bundled extensions. A digest is fixed when the store opens and again on reload.
  const builtins = new Map();
  const problems = new Map();
  function scanBuiltin(name) {
    const dir = join(root, "plugins", name);
    builtins.delete(name);
    problems.delete(name);
    try {
      const manifest = readManifest(dir, { legacy: true });
      if (manifest.id !== name) throw new ExtensionError("The folder name must match the ID.");
      const record = {
        source: "builtin",
        provenance: "builtin",
        id: name,
        version: manifest.version,
        dir,
        manifest,
        digest: treeDigest(dir),
      };
      try {
        validateFiles(dir, manifest);
        if (!supportsHost(manifest.engines.t3Host)) throw incompatible(manifest);
      } catch (error) {
        record.error = error.message;
        record.unbuilt = needsWeb(record);
        if (record.unbuilt) record.error = "Build this extension with npm run extensions:build.";
      }
      builtins.set(name, record);
    } catch (error) {
      problems.set(name, error.message);
    }
  }
  function needsWeb({ dir, manifest }) {
    if (!manifest.web) return false;
    try {
      regularFile(dir, manifest.web.entry);
      return false;
    } catch {
      return true;
    }
  }
  function incompatible(manifest) {
    return new ExtensionError(
      `${manifest.name} ${manifest.version} needs host ${manifest.engines.t3Host}.`,
      "INCOMPATIBLE_HOST",
      426,
    );
  }
  function builtin(id) {
    const record = builtins.get(id);
    if (record?.unbuilt && !needsWeb(record)) scanBuiltin(id);
    return builtins.get(id) ?? null;
  }
  for (const name of names(join(root, "plugins")))
    if (existsSync(join(root, "plugins", name, "plugin.json"))) scanBuiltin(name);

  function seed() {
    const ids = enabled ?? readJSON(join(root, "plugins.json")) ?? [];
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length)
      throw new ExtensionError("List each built-in extension once.");
    const extensions = {};
    for (const id of ids) {
      const record = builtin(id);
      if (!record)
        throw new ExtensionError(
          `The built-in extension "${id}" is unavailable. ${problems.get(id) ?? ""}`.trim(),
          "NOT_FOUND",
          404,
        );
      const { source, version, digest } = record;
      extensions[id] = {
        source,
        version,
        enabled: true,
        digest,
        nativeApproval: record.manifest.trust === "native" ? digest : null,
        mcpApproval: null,
      };
    }
    checkRegistry(ids.map((id) => builtin(id).manifest));
    return { format: 2, revision: 1, extensions };
  }
  let stateCache = { stamp: null, value: null };
  function readState() {
    const stamp = fileStamp(stateFile);
    if (stamp === null) {
      stateCache = { stamp: null, value: null };
      return null;
    }
    if (stamp === stateCache.stamp && stateCache.value !== null) return stateCache.value;
    const state = readJSON(stateFile);
    if (state === null) {
      stateCache = { stamp: null, value: null };
      return null;
    }
    const valid =
      state?.format === 2 &&
      Number.isSafeInteger(state.revision) &&
      state.extensions &&
      typeof state.extensions === "object" &&
      Object.entries(state.extensions).every(
        ([id, entry]) =>
          isId(id) &&
          ["builtin", "installed"].includes(entry?.source) &&
          isVersion(entry.version) &&
          HASH.test(entry.digest) &&
          typeof entry.enabled === "boolean" &&
          [entry.nativeApproval, entry.mcpApproval].every((v) => v === null || HASH.test(v)),
      );
    if (!valid) {
      stateCache = { stamp: null, value: null };
      throw new ExtensionError(
        "The extension store is damaged. Restore or remove " + stateFile,
        "STORE_DAMAGED",
        503,
      );
    }
    stateCache = { stamp, value: state };
    return state;
  }
  let initial = readState() ? null : seed();
  if (initial && !readOnly) {
    // A hard link creates the file only when no other process got there first.
    const temp = `${stateFile}.${randomUUID()}.tmp`;
    atomicWrite(temp, initial);
    try {
      linkSync(temp, stateFile);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    } finally {
      rmSync(temp, { force: true });
    }
    initial = null;
  }
  const state = () => readState() ?? initial ?? seed();

  const installed = new Map();
  function installedRecord(id, version, fresh = false) {
    const name = id + "@" + version;
    if (!fresh && installed.has(name)) return installed.get(name);
    installed.delete(name);
    const receipt = readJSON(receiptFile(id, version));
    if (!receipt?.manifest || !HASH.test(receipt.sha256)) return null;
    const dir = versionDir(id, version);
    const record = {
      source: "installed",
      provenance: receipt.signed ? "signed" : "unsigned",
      id,
      version,
      dir,
      manifest: { ...receipt.manifest, legacyRoutes: id === "studio" },
      digest: receipt.sha256,
      tree: receipt.tree,
    };
    try {
      if (treeDigest(dir) !== receipt.tree) throw Error();
    } catch {
      record.damaged = true;
      record.error = "The installed files changed. Uninstall this version, then install it again.";
    }
    if (!record.damaged && !supportsHost(record.manifest.engines.t3Host))
      record.error = incompatible(record.manifest).message;
    installed.set(name, record);
    return record;
  }
  const installedVersions = (id) =>
    names(at("receipts", id))
      .filter((name) => name.endsWith(".json"))
      .map((name) => installedRecord(id, name.slice(0, -5)))
      .filter(Boolean);

  // Uncommitted changes, visible while a candidate starts.
  const staged = new Map();
  function lookup(id, data = state()) {
    const entry = staged.has(id) ? staged.get(id) : data.extensions[id];
    if (entry?.source === "installed") {
      const record = installedRecord(id, entry.version);
      if (record && record.digest === entry.digest) return { record, entry };
      const manifest = {
        id,
        aliases: [],
        name: id,
        version: entry.version,
        trust: "native",
        activationEvents: [],
        permissions: [],
        contributes: { views: [], commands: [] },
        legacyRoutes: false,
      };
      const error =
        "The installed files are missing. Uninstall this version, then install it again.";
      return {
        record: { ...entry, id, dir: null, manifest, provenance: "unsigned", damaged: true, error },
        entry,
      };
    }
    const record = builtin(id);
    return record ? { record, entry: entry ?? null } : null;
  }
  function ids(data) {
    return [...new Set([...builtins.keys(), ...Object.keys(data.extensions), ...staged.keys()])]
      .filter((id) => lookup(id, data))
      .sort();
  }
  function canonical(value, data = state()) {
    if (!isId(value)) throw new ExtensionError("Invalid extension ID.");
    if (lookup(value, data)) return value;
    return ids(data).find((id) => lookup(id, data).record.manifest.aliases.includes(value)) ?? null;
  }
  function approved(record, entry) {
    if (record.manifest.trust !== "native") return true;
    if (record.source === "builtin" && SHIPPED.has(record.id)) return true;
    return entry?.source === record.source && entry.nativeApproval === record.digest;
  }
  function facts({ record, entry }) {
    const native = record.manifest.trust === "native";
    const current = approved(record, entry);
    const wanted = entry?.enabled === true;
    const error =
      wanted && !current && !record.error
        ? "This extension changed. Review it, then enable it again."
        : record.error;
    return {
      digest: record.digest,
      enabled: wanted && current && !record.damaged,
      nativeApproved: native && current,
      mcpApproved:
        Boolean(record.manifest.contributes.mcp) &&
        entry?.source === record.source &&
        entry.mcpApproval === record.digest,
      error,
    };
  }
  function summarize(found, data) {
    const { record } = found;
    const { id, aliases, name, version, trust, permissions, contributes } = record.manifest;
    const { digest, enabled, nativeApproved, mcpApproved, error } = facts(found);
    const summary = {
      id,
      aliases,
      name,
      version,
      digest,
      source: record.source,
      provenance: record.provenance,
      trust,
      enabled,
      status: enabled ? "idle" : found.entry?.enabled ? "failed" : "disabled",
      nativeApproved,
      mcpApproved,
      permissions,
      // A view needs its built entry. The native half still works without one.
      contributes: record.unbuilt ? { ...contributes, views: [], commands: [] } : contributes,
      pendingJobs: 0,
    };
    if (error) summary.error = error;
    const candidate = data && pendingCandidate(id, data);
    if (candidate) {
      const { name, version, trust, permissions, contributes } = candidate.manifest;
      const { digest, provenance } = candidate;
      summary.candidate = { name, version, digest, provenance, trust, permissions, contributes };
    }
    return summary;
  }
  // An installed version waiting for approval behind the one in use.
  function pendingCandidate(id, data = state()) {
    const { record } = lookup(id, data);
    return installedVersions(id).find((item) => item.digest !== record.digest) ?? null;
  }
  function list() {
    const data = state();
    return ids(data).map((id) => summarize(lookup(id, data), data));
  }
  function get(value) {
    const data = state();
    const id = canonical(value, data);
    return id ? summarize(lookup(id, data), data) : null;
  }
  function resolve(value) {
    const data = state();
    const id = canonical(value, data);
    if (!id) throw missing(value);
    const found = lookup(id, data);
    const { record } = found;
    return {
      ...record.manifest,
      ...facts(found),
      source: record.source,
      dir: record.dir,
    };
  }

  // Native code only runs from the exact files the user approved.
  function verify(id, digest) {
    const found = lookup(id);
    const match = [found?.record, builtin(id), ...installedVersions(id)].find(
      (item) => item && item.digest === digest,
    );
    if (!match)
      throw new ExtensionError(
        "This extension changed. Review the current version and try again.",
        "DIGEST_MISMATCH",
        409,
      );
    if (match.source === "installed") {
      const record = installedRecord(id, match.version, true);
      if (!record || record.damaged)
        throw new ExtensionError(
          record?.error ?? "The installed files are missing.",
          "DAMAGED",
          409,
        );
    }
    if (!supportsHost(match.manifest.engines.t3Host)) throw incompatible(match.manifest);
    validateFiles(match.dir, match.manifest);
    return match;
  }
  function conflicts(manifest, data = state(), enabledOnly = false) {
    const others = ids(data)
      .filter((id) => id !== manifest.id)
      .map((id) => lookup(id, data))
      .filter((found) => !enabledOnly || facts(found).enabled)
      .map((found) => found.record.manifest);
    checkRegistry([...others, manifest]);
  }

  async function acquire() {
    mkdirSync(at("staging"), { recursive: true, mode: 0o700 });
    const token = randomUUID();
    const temp = mkdtempSync(at("staging", "lock-"));
    writeFileSync(join(temp, "owner.json"), JSON.stringify({ pid: process.pid, token }));
    const lock = at("lock");
    const deadline = Date.now() + lockTimeout;
    try {
      for (;;) {
        try {
          // Renaming onto a non-empty directory fails, so only one process wins.
          renameSync(temp, lock);
          break;
        } catch (error) {
          if (!["ENOTEMPTY", "EEXIST", "EPERM"].includes(error.code)) throw error;
        }
        const owner = readJSON(join(lock, "owner.json"));
        if (owner && !isAlive(owner.pid)) {
          const stale = at("staging", "stale-" + randomUUID());
          try {
            renameSync(lock, stale);
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
            continue;
          }
          // Another process may have replaced the stale lock in between. Give it back.
          if (readJSON(join(stale, "owner.json"))?.token === owner.token)
            rmSync(stale, { recursive: true, force: true });
          else renameSync(stale, lock);
          continue;
        }
        if (Date.now() > deadline)
          throw new ExtensionError(
            "Another extension change is in progress. Try again shortly.",
            "STORE_BUSY",
            409,
          );
        await delay(25);
      }
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
    return () => {
      if (readJSON(join(lock, "owner.json"))?.token !== token) return;
      // Move it away in one step. Deleting in place lets another process claim a half-empty lock.
      const done = at("staging", "done-" + randomUUID());
      renameSync(lock, done);
      rmSync(done, { recursive: true, force: true });
    };
  }
  function cleanStaging() {
    for (const name of names(at("staging"))) {
      const path = at("staging", name);
      // Other processes may be using these while they wait for the lock or release it.
      const shared = /^(?:lock|stale|done)-/.test(name);
      const modified = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
      if (!shared || Date.now() - modified > 3_600_000)
        rmSync(path, { recursive: true, force: true });
    }
  }

  async function installUnlocked({ source, path, id, version }) {
    const work = mkdtempSync(at("staging", "install-"));
    try {
      const archive = join(work, "package.t3ext");
      let envelope = null;
      if (source === "catalog") {
        const found = canonical(id);
        await catalog({ id: found ?? id, version, destination: archive }, { key: publicKey() });
        envelope = "catalog";
      } else {
        if (!["package", "directory"].includes(source))
          throw new ExtensionError("Choose a package, directory or catalog extension.");
        if (typeof path !== "string" || !isAbsolute(path))
          throw new ExtensionError("Choose an absolute path.");
        if (source === "directory") {
          if (!existsSync(join(path, "plugin.json")))
            throw new ExtensionError("The directory needs a plugin.json file.", "MISSING_FILE");
          writeFileSync(archive, packExtension(path), { flag: "wx", mode: 0o600 });
        } else envelope = readEnvelope(path);
      }
      const copy = join(work, "verified.t3ext");
      const actual = await copyArchive(source === "package" ? path : archive, copy);
      let release = null;
      if (envelope && envelope !== "catalog") {
        release = authenticateExtension(envelope, publicKey());
        if (release.sha256 !== actual.sha256 || release.bytes !== actual.bytes)
          throw new ExtensionError(
            "The package does not match its signature.",
            "INVALID_SIGNATURE",
          );
      }
      const files = join(work, "files");
      mkdirSync(files);
      await extractExtension(copy, files);
      const { legacyRoutes: _legacyRoutes, ...manifest } = readManifest(files);
      validateFiles(files, manifest);
      const expected =
        release ?? (source === "catalog" ? { id: canonical(id) ?? id, version } : manifest);
      if (manifest.id !== expected.id || manifest.version !== expected.version)
        throw new ExtensionError("The package does not match its release.", "INVALID_PACKAGE");
      if (!supportsHost(manifest.engines.t3Host)) throw incompatible(manifest);
      conflicts(manifest);

      const signed = envelope !== null;
      const tree = treeDigest(files);
      const target = versionDir(manifest.id, manifest.version);
      const old = installedRecord(manifest.id, manifest.version, true);
      const same = old && !old.damaged && (old.digest === actual.sha256 || old.tree === tree);
      if (old && !old.damaged && !same)
        throw new ExtensionError(
          `${manifest.id} ${manifest.version} is installed with other contents. Choose a new version.`,
          "VERSION_CONFLICT",
          409,
        );
      if (old?.damaged && old.digest !== actual.sha256)
        throw new ExtensionError(
          `Uninstall the damaged ${manifest.id} ${manifest.version} first.`,
          "VERSION_CONFLICT",
          409,
        );
      if (!same) {
        rmSync(target, { recursive: true, force: true });
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        renameSync(files, target);
      }
      if (!same || (signed && old.provenance === "unsigned" && old.digest === actual.sha256))
        atomicWrite(receiptFile(manifest.id, manifest.version), {
          format: 2,
          id: manifest.id,
          version: manifest.version,
          ...actual,
          tree,
          signed,
          source,
          installedAt: new Date().toISOString(),
          manifest,
        });
      return installedRecord(manifest.id, manifest.version, true);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  function prune(id, keep) {
    for (const name of names(at("receipts", id)))
      if (name.endsWith(".json") && !keep.includes(name.slice(0, -5)))
        dropVersion(id, name.slice(0, -5));
    for (const version of names(at("installed", id)))
      if (!keep.includes(version)) dropVersion(id, version);
    if (!keep.length)
      for (const folder of ["receipts", "installed"])
        rmSync(at(folder, id), { recursive: true, force: true });
  }
  function dropVersion(id, version) {
    installed.delete(id + "@" + version);
    rmSync(receiptFile(id, version), { force: true });
    rmSync(versionDir(id, version), { recursive: true, force: true });
  }
  function persist() {
    const current = state();
    const data = { ...current, extensions: { ...current.extensions } };
    for (const [id, entry] of staged) {
      if (entry) data.extensions[id] = entry;
      else delete data.extensions[id];
    }
    data.revision++;
    atomicWrite(stateFile, data);
    stateCache = { stamp: fileStamp(stateFile), value: data };
    staged.clear();
    return data.revision;
  }

  const tx = {
    verify,
    conflicts: (manifest) => conflicts(manifest, state(), true),
    approved: (record) => approved(record, lookup(record.id)?.entry),
    entry(id) {
      const { record, entry } = lookup(id);
      const { source, version, digest } = record;
      const same = entry?.source === source && (source === "builtin" || entry.digest === digest);
      return {
        source,
        version,
        enabled: entry?.enabled ?? false,
        digest,
        nativeApproval: (same && entry.nativeApproval) || null,
        mcpApproval: (same && entry.mcpApproval) || null,
      };
    },
    // Reads a bundled extension from disk again.
    refresh(id) {
      if (builtins.has(id) || problems.has(id)) scanBuiltin(id);
      if (problems.has(id)) throw new ExtensionError(problems.get(id), "INVALID_MANIFEST");
    },
    stage: (id, entry) => staged.set(id, entry),
    rollback: () => staged.clear(),
    commit: persist,
    async install(options) {
      const record = await installUnlocked(options);
      const { id, version, digest } = record;
      const found = lookup(id);
      if (found?.record.digest === digest) {
        prune(id, [version]);
        return get(id);
      }
      if (found && facts(found).enabled) {
        // Keep the approved version running until the user enables this one.
        prune(id, [version, found.record.version]);
        return summarize({ record, entry: null });
      }
      staged.set(id, {
        source: "installed",
        version,
        enabled: false,
        digest,
        nativeApproval: null,
        mcpApproval: null,
      });
      persist();
      prune(id, [version]);
      return get(id);
    },
    prune,
  };
  let queue = Promise.resolve();
  // Runs one change at a time, in this process and across processes.
  function transaction(run) {
    if (readOnly)
      return Promise.reject(new ExtensionError("This store is read-only.", "DENIED", 403));
    const result = queue.then(async () => {
      const release = await acquire();
      try {
        cleanStaging();
        return await run(tx);
      } finally {
        staged.clear();
        release();
      }
    });
    queue = result.catch(() => {});
    return result;
  }
  const install = (options) => transaction(() => tx.install(options));
  // Merges fields into one extension's saved entry and increments the revision.
  const commit = (value, changes) =>
    transaction(() => {
      const id = canonical(value);
      if (!id) throw missing(value);
      staged.set(id, { ...tx.entry(id), ...changes });
      persist();
      return get(id);
    });
  // Removes installed versions and reveals a disabled built-in. Project data stays.
  function removeUnlocked(value) {
    const id = canonical(value);
    if (!id) throw missing(value);
    const { record } = lookup(id);
    if (record.source === "builtin") {
      if (!installedVersions(id).length)
        throw new ExtensionError(
          "A built-in extension can be disabled, not uninstalled.",
          "BUILTIN",
          409,
        );
      // Only an unused candidate goes. The active built-in keeps its state.
    } else staged.set(id, null);
    const revision = persist();
    prune(id, []);
    return { removed: true, revision };
  }
  tx.remove = removeUnlocked;
  const remove = (value) => transaction(() => removeUnlocked(value));

  function projectFile(folder, value, libraryId, projectId, name) {
    for (const part of [libraryId, projectId])
      if (typeof part !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(part))
        throw new ExtensionError("Invalid project storage.");
    return at(folder, canonical(value) ?? value, libraryId, projectId + name);
  }
  const storageCache = new Map();
  const storageFile = (id, libraryId, projectId) =>
    projectFile("data", id, libraryId, projectId, "/storage.json");
  function readStorage(id, libraryId, projectId) {
    const file = storageFile(id, libraryId, projectId);
    const stamp = fileStamp(file);
    if (stamp === null) {
      storageCache.delete(file);
      return {};
    }
    const cached = storageCache.get(file);
    if (cached && cached.stamp === stamp) return cached.value;
    const data = readJSON(file);
    if (data === null) {
      storageCache.delete(file);
      return {};
    }
    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      !Object.values(data).every((value) => typeof value === "string")
    ) {
      storageCache.delete(file);
      renameSync(file, file + ".damaged");
      return {};
    }
    if (storageCache.size >= 256) storageCache.delete(storageCache.keys().next().value);
    storageCache.set(file, { stamp, value: data });
    return data;
  }
  async function writeStorage(id, libraryId, projectId, name, value) {
    if (typeof name !== "string" || !name || name.length > KEY_LIMIT)
      throw new ExtensionError("Storage keys can have up to 128 characters.");
    if (value !== null && typeof value !== "string")
      throw new ExtensionError("Storage values must be text or null.");
    if (value !== null && Buffer.byteLength(value) > VALUE_LIMIT)
      throw new ExtensionError("A storage value is larger than 16 KiB.", "TOO_LARGE", 413);
    const data = new Map(Object.entries(readStorage(id, libraryId, projectId)));
    if (value === null) data.delete(name);
    else data.set(name, value);
    const next = Object.fromEntries(data);
    if (Buffer.byteLength(JSON.stringify(next)) > STORAGE_LIMIT)
      throw new ExtensionError("This project's storage is full.", "TOO_LARGE", 413);
    const file = storageFile(id, libraryId, projectId);
    atomicWrite(file, next);
    storageCache.set(file, { stamp: fileStamp(file), value: next });
  }

  // An index of unfinished work. The project's own job files stay authoritative.
  function readJobs(value) {
    const dir = at("jobs", canonical(value) ?? value);
    const jobs = [];
    for (const libraryId of names(dir))
      for (const name of names(join(dir, libraryId))) {
        if (!name.endsWith(".json")) continue;
        const saved = readJSON(join(dir, libraryId, name));
        const entries = Array.isArray(saved) ? saved : saved?.jobs;
        if (Array.isArray(entries)) jobs.push(...entries.map((job) => ({ ...job, libraryId })));
        // An unreadable index cannot prove that paid work has finished.
        else
          jobs.push({
            projectId: name.slice(0, -5),
            key: name,
            kind: "generation",
            status: "unreadable",
            resumable: false,
            blocksLifecycle: true,
            libraryId,
          });
      }
    return jobs;
  }
  // Replaces one project's unfinished jobs. An empty list removes the record.
  async function writeJobs(value, libraryId, projectId, jobs) {
    if (!Array.isArray(jobs) || jobs.some((job) => !job || typeof job !== "object"))
      throw new ExtensionError("Invalid job list.");
    const file = projectFile("jobs", value, libraryId, projectId, ".json");
    if (jobs.length) atomicWrite(file, jobs);
    else rmSync(file, { force: true });
  }

  return {
    root,
    storeDir,
    list,
    get,
    resolve,
    canonical,
    problems: () => Object.fromEntries(problems),
    revision: () => state().revision,
    install,
    commit,
    remove,
    transaction,
    readStorage,
    writeStorage,
    readJobs,
    writeJobs,
  };
}
