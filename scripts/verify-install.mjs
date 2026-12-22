import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const MAX_BYTES = 128 * 1024 * 1024;
const FORBIDDEN = new Set(["studio-connect.json", ".env", ".env.local", ".env.production"]);

function inspectArchive(archiveFile) {
  const lower = archiveFile.toLowerCase();
  const isZip = lower.endsWith(".zip");
  let entries = [];
  if (isZip) {
    const res = NodeChildProcess.spawnSync("unzip", ["-Z1", archiveFile], { encoding: "utf8" });
    if (res.status !== 0) throw new Error(`Could not inspect zip archive: ${res.stderr}`);
    entries = res.stdout.split(/\r?\n/).filter(Boolean);
  } else {
    const verbose = NodeChildProcess.spawnSync("tar", ["-tzvf", archiveFile], {
      encoding: "utf8",
    });
    if (verbose.status !== 0) throw new Error(`Could not inspect tar archive: ${verbose.stderr}`);
    for (const line of verbose.stdout.split(/\r?\n/)) {
      if (line.startsWith("l") || line.startsWith("h")) {
        throw new Error(`Archive contains forbidden link entry: ${line}`);
      }
    }
    const list = NodeChildProcess.spawnSync("tar", ["-tzf", archiveFile], { encoding: "utf8" });
    if (list.status !== 0) throw new Error(`Could not list tar entries: ${list.stderr}`);
    entries = list.stdout.split(/\r?\n/).filter(Boolean);
  }

  let hasIndex = false;
  for (const raw of entries) {
    const cleaned = raw.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!cleaned) continue;
    if (cleaned.startsWith("/") || cleaned.split("/").includes("..")) {
      throw new Error(`Unsafe path in archive: ${raw}`);
    }
    const base = NodePath.posix.basename(cleaned);
    if (FORBIDDEN.has(base) || base.startsWith(".env.")) {
      throw new Error(`Archive contains forbidden private file: ${raw}`);
    }
    const parts = cleaned.split("/").filter(Boolean);
    if (
      (parts.length === 1 && parts[0] === "index.html") ||
      (parts.length === 2 && parts[1] === "index.html") ||
      (parts.length === 3 && parts[1] === "dist" && parts[2] === "index.html")
    ) {
      hasIndex = true;
    }
  }
  if (!hasIndex) {
    throw new Error("Archive does not contain index.html at root or dist/.");
  }
  return entries.length;
}

export async function verifyInstall({ install, ref, manifestUrl }, tmp) {
  if (install.type === "llms") {
    const res = await fetch(install.url, {
      headers: { "user-agent": "t3extensions-registry-ci/1.0" },
      redirect: "follow",
    });
    if (!res.ok) {
      throw new Error(
        `${manifestUrl}: setup guide failed with HTTP ${res.status} (${install.url}).`,
      );
    }
    console.log(`Verified ${ref} [llms]: ${install.url}`);
    return;
  }

  const targets = [
    { label: "default", url: install.url, sha256: install.sha256 },
    ...Object.entries(install.builds ?? {}).map(([ver, entry]) => ({
      label: ver,
      url: entry.url,
      sha256: entry.sha256,
    })),
  ];
  const seenUrls = new Set();
  for (const target of targets) {
    if (seenUrls.has(`${target.url}#${target.sha256}`)) continue;
    seenUrls.add(`${target.url}#${target.sha256}`);
    const response = await fetch(target.url, {
      headers: { "user-agent": "t3extensions-registry-ci/1.0" },
      redirect: "follow",
    });
    if (!response.ok) {
      throw new Error(
        `${manifestUrl} (${target.label}): download failed with HTTP ${response.status} (${target.url}).`,
      );
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_BYTES) {
      throw new Error(
        `${manifestUrl} (${target.label}): archive size (${bytes.byteLength} bytes) is out of bounds.`,
      );
    }
    const actualHash = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
    if (actualHash !== target.sha256) {
      throw new Error(
        `${manifestUrl} (${target.label}): SHA-256 mismatch.\nDeclared: ${target.sha256}\nActual:   ${actualHash}`,
      );
    }

    const ext = target.url.toLowerCase().endsWith(".zip") ? ".zip" : ".tar.gz";
    const safeLabel = target.label.replace(/[^a-zA-Z0-9._-]/g, "_");
    const archivePath = NodePath.join(tmp, `${safeLabel}${ext}`);
    NodeFS.writeFileSync(archivePath, bytes);
    const fileCount = inspectArchive(archivePath);
    console.log(
      `Verified ${ref} [${target.label}]: ${fileCount} files, ${(bytes.byteLength / (1024 * 1024)).toFixed(2)} MB, SHA-256 matched.`,
    );
  }
}
