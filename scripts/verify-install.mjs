import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const MAX_BYTES = 128 * 1024 * 1024;
const FORBIDDEN = new Set(["studio-connect.json", ".env", ".env.local", ".env.production"]);

// `temporary` marks failures that aren't the author's fault, so nobody gets an issue for them.
function networkError(url, cause) {
  return Object.assign(new Error(`Could not reach ${url}: ${cause.message}`, { cause }), { temporary: true });
}

async function request(url, options) {
  try {
    return await fetch(url, {
      headers: { "user-agent": "t3extensions-registry-ci/1.0" },
      redirect: "follow",
      ...options,
    });
  } catch (error) {
    throw networkError(url, error);
  }
}

// Confirms the files still exist without downloading them again.
export async function checkDownloads({ install }) {
  const urls = new Set([install.url, ...Object.values(install.builds ?? {}).map((build) => build.url)]);
  for (const url of urls) {
    const { status } = await request(url, { method: "HEAD", signal: AbortSignal.timeout(30_000) });
    if (status === 404 || status === 410) throw new Error(`Download is missing: HTTP ${status} (${url}).`);
  }
}

// Stops reading at maxBytes so an oversized response can't exhaust memory.
export async function download(url, { maxBytes = MAX_BYTES, signal } = {}) {
  const response = await request(url, { signal });
  if (!response.ok) {
    throw Object.assign(new Error(`Download failed with HTTP ${response.status} (${url}).`), {
      temporary: response.status >= 500 || [403, 408, 429].includes(response.status),
    });
  }
  const chunks = [];
  let size = 0;
  const body = (response.body ?? new Blob([]).stream()).getReader();
  for (;;) {
    const { done, value } = await body.read().catch((error) => {
      throw networkError(url, error);
    });
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await body.cancel();
      throw new Error(`Download is larger than ${maxBytes} bytes (${url}).`);
    }
    chunks.push(value);
  }
  if (size === 0) throw new Error(`Download is empty (${url}).`);
  return Buffer.concat(chunks);
}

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

export async function verifyInstall({ install, ref, manifestUrl }, tmp, signal) {
  if (install.type === "llms") {
    await download(install.url, { signal });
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
    const bytes = await download(target.url, { signal });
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
