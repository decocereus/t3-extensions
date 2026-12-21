import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const HASH_PATTERN = /^[a-f0-9]{64}$/i;

export function sha256Buffer(buffer) {
  return NodeCrypto.createHash("sha256").update(buffer).digest("hex");
}

export function sha256File(filePath) {
  return sha256Buffer(NodeFS.readFileSync(filePath));
}

export async function downloadArchive(url, destFile, expectedSha256) {
  const response = await fetch(url, {
    headers: { "user-agent": "t3ext-cli/0.1.0" },
    redirect: "follow",
  });
  if (!response.ok) {
    throw new Error(`Download failed with HTTP ${response.status} for ${url}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_ARCHIVE_BYTES) {
    throw new Error(`Downloaded archive size (${bytes.byteLength} bytes) is out of bounds.`);
  }
  const actualHash = sha256Buffer(bytes);
  if (expectedSha256) {
    if (!HASH_PATTERN.test(expectedSha256)) {
      throw new Error(`Invalid expected SHA-256 hash: ${expectedSha256}`);
    }
    if (actualHash !== expectedSha256.toLowerCase()) {
      throw new Error(
        `SHA-256 mismatch for ${url}.\nExpected: ${expectedSha256.toLowerCase()}\nActual:   ${actualHash}`,
      );
    }
  }
  NodeFS.mkdirSync(NodePath.dirname(destFile), { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(destFile, bytes);
  return { file: destFile, sha256: actualHash, bytes: bytes.byteLength };
}

function assertSafeEntryPath(entry) {
  const cleaned = entry.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!cleaned) return;
  if (cleaned.startsWith("/") || /^[a-zA-Z]:/.test(cleaned)) {
    throw new Error(`Archive contains an absolute path: ${entry}`);
  }
  const parts = cleaned.split("/");
  if (parts.some((part) => part === "..")) {
    throw new Error(`Archive contains path traversal: ${entry}`);
  }
}

function detectFormat(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".zip")) return "zip";
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz") || lower.endsWith(".t3ext")) return "tgz";
  const header = NodeFS.readFileSync(filePath).subarray(0, 4);
  if (header[0] === 0x50 && header[1] === 0x4b) return "zip";
  if (header[0] === 0x1f && header[1] === 0x8b) return "tgz";
  throw new Error(`Unsupported archive format for ${filePath}. Expected .tar.gz, .tgz, or .zip.`);
}

export function extractArchiveSafely(archiveFile, destDir) {
  const format = detectFormat(archiveFile);
  NodeFS.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  if (format === "tgz") {
    const list = NodeChildProcess.spawnSync("tar", ["-tzvf", archiveFile], { encoding: "utf8" });
    if (list.status !== 0) {
      throw new Error(`Could not inspect tar archive: ${list.stderr.trim()}`);
    }
    for (const line of list.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (line.startsWith("l") || line.startsWith("h")) {
        throw new Error(`Archive contains a link entry, which is not permitted: ${line}`);
      }
      const nameResult = NodeChildProcess.spawnSync("tar", ["-tzf", archiveFile], {
        encoding: "utf8",
      });
      if (nameResult.status !== 0) {
        throw new Error(`Could not list tar archive paths: ${nameResult.stderr.trim()}`);
      }
      for (const entry of nameResult.stdout.split(/\r?\n/)) {
        if (entry) assertSafeEntryPath(entry);
      }
      break;
    }
    const extract = NodeChildProcess.spawnSync("tar", ["-xzf", archiveFile, "-C", destDir], {
      encoding: "utf8",
    });
    if (extract.status !== 0) {
      throw new Error(`Could not extract tar archive: ${extract.stderr.trim()}`);
    }
  } else {
    const list = NodeChildProcess.spawnSync("unzip", ["-Z1", archiveFile], { encoding: "utf8" });
    if (list.status !== 0) {
      throw new Error(`Could not inspect zip archive: ${list.stderr.trim()}`);
    }
    for (const entry of list.stdout.split(/\r?\n/)) {
      if (entry) assertSafeEntryPath(entry);
    }
    const extract = NodeChildProcess.spawnSync("unzip", ["-qq", archiveFile, "-d", destDir], {
      encoding: "utf8",
    });
    if (extract.status !== 0) {
      throw new Error(`Could not extract zip archive: ${extract.stderr.trim()}`);
    }
  }
  assertNoSymlinks(destDir);
  return unwrapSingleRoot(destDir);
}

function assertNoSymlinks(dir) {
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const full = NodePath.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Extracted archive contains a symlink: ${entry.name}`);
    }
    if (entry.isDirectory()) assertNoSymlinks(full);
  }
}

function unwrapSingleRoot(dir) {
  if (NodeFS.existsSync(NodePath.join(dir, "index.html"))) return dir;
  const entries = NodeFS.readdirSync(dir, { withFileTypes: true }).filter(
    (entry) => entry.name !== "__MACOSX" && !entry.name.startsWith("."),
  );
  if (entries.length === 1 && entries[0]?.isDirectory()) {
    const nested = NodePath.join(dir, entries[0].name);
    if (NodeFS.existsSync(NodePath.join(nested, "index.html"))) return nested;
    const distDir = NodePath.join(nested, "dist");
    if (NodeFS.existsSync(NodePath.join(distDir, "index.html"))) return distDir;
  }
  return dir;
}

export function buildFileManifest(dir) {
  const files = {};
  const walk = (current, prefix = "") => {
    for (const entry of NodeFS.readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error(`Symlinks are not allowed: ${entry.name}`);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = NodePath.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        files[rel] = sha256File(full);
      }
    }
  };
  walk(dir);
  return files;
}

// Writes index.html last so T3 Code desktop's folder watcher reloads only after all assets land.
export function installFrontendDirectory(sourceDir, activeDir, metadata) {
  const indexSrc = NodePath.join(sourceDir, "index.html");
  if (!NodeFS.existsSync(indexSrc)) {
    throw new Error(`Frontend directory ${sourceDir} does not contain an index.html file.`);
  }
  const files = buildFileManifest(sourceDir);
  NodeFS.mkdirSync(activeDir, { recursive: true, mode: 0o755 });

  const existing = NodeFS.readdirSync(activeDir);
  for (const name of existing) {
    if (name === "index.html") continue;
    NodeFS.rmSync(NodePath.join(activeDir, name), { recursive: true, force: true });
  }

  for (const rel of Object.keys(files)) {
    if (rel === "index.html") continue;
    const target = NodePath.join(activeDir, rel);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.copyFileSync(NodePath.join(sourceDir, rel), target);
  }

  const receipt = {
    schema: 1,
    slug: metadata.slug,
    name: metadata.name,
    source: metadata.source,
    installedAt: new Date().toISOString(),
    files,
  };
  NodeFS.writeFileSync(
    NodePath.join(activeDir, "t3ext-manifest.json"),
    JSON.stringify(receipt, null, 2) + "\n",
  );

  // Copy index.html last to trigger T3 desktop's watcher once assets and manifest are complete.
  NodeFS.copyFileSync(indexSrc, NodePath.join(activeDir, "index.html"));
  return receipt;
}

export function backupActiveToPrevious(activeDir, previousDir) {
  if (!NodeFS.existsSync(NodePath.join(activeDir, "index.html"))) return false;
  const stage = `${previousDir}.${process.pid}.${Date.now()}.tmp`;
  NodeFS.rmSync(stage, { recursive: true, force: true });
  NodeFS.mkdirSync(stage, { recursive: true, mode: 0o755 });
  try {
    NodeFS.cpSync(activeDir, stage, {
      recursive: true,
      filter: (src) => NodePath.basename(src) !== "studio-connect.json",
    });
    NodeFS.rmSync(previousDir, { recursive: true, force: true });
    NodeFS.renameSync(stage, previousDir);
    return true;
  } finally {
    NodeFS.rmSync(stage, { recursive: true, force: true });
  }
}

export function restorePreviousToActive(previousDir, activeDir) {
  const prevIndex = NodePath.join(previousDir, "index.html");
  if (!NodeFS.existsSync(prevIndex)) {
    throw new Error("No previous frontend backup is available to roll back to.");
  }
  const files = buildFileManifest(previousDir);
  NodeFS.mkdirSync(activeDir, { recursive: true, mode: 0o755 });
  for (const name of NodeFS.readdirSync(activeDir)) {
    if (name === "index.html" || name === "studio-connect.json") continue;
    NodeFS.rmSync(NodePath.join(activeDir, name), { recursive: true, force: true });
  }
  for (const rel of Object.keys(files)) {
    if (rel === "index.html") continue;
    const target = NodePath.join(activeDir, rel);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.copyFileSync(NodePath.join(previousDir, rel), target);
  }
  NodeFS.copyFileSync(prevIndex, NodePath.join(activeDir, "index.html"));
  return Object.keys(files).length;
}
