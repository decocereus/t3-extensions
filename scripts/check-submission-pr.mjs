// Deterministic safety gate for community namespace registration PRs.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  resolveNamespaceUrl,
  validateFrontendManifest,
  validateNamespace,
} from "../registry/validate.mjs";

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

async function main() {
  const prAuthor = (process.env.PR_AUTHOR ?? "").trim().toLowerCase();
  const baseSha = process.env.BASE_SHA;
  const headSha = process.env.HEAD_SHA;
  if (!prAuthor || !baseSha || !headSha) {
    throw new Error("Expected PR_AUTHOR, BASE_SHA, and HEAD_SHA environment variables.");
  }

  const diff = NodeChildProcess.spawnSync(
    "git",
    ["diff", "--name-only", `${baseSha}...${headSha}`],
    { encoding: "utf8" },
  );
  if (diff.status !== 0) throw new Error(`git diff failed: ${diff.stderr}`);
  const changed = diff.stdout.split(/\r?\n/).filter(Boolean);
  if (changed.length === 0) throw new Error("No changed files in submission PR.");

  const expectedFile = `registry/namespaces/${prAuthor}.json`;
  const unexpected = changed.filter((file) => file !== expectedFile);
  if (unexpected.length > 0) {
    throw new Error(
      `Namespace PRs by @${prAuthor} may only add or edit ${expectedFile}. Unexpected files:\n${unexpected.join("\n")}`,
    );
  }

  const ns = JSON.parse(NodeFS.readFileSync(expectedFile, "utf8"));
  validateNamespace(ns, expectedFile);
  if (ns.namespace !== `@${prAuthor}`) {
    throw new Error(`${expectedFile}: namespace "${ns.namespace}" must match "@${prAuthor}".`);
  }

  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3ext-pr-check-"));
  try {
    for (const itemName of ns.items) {
      const manifestUrl = resolveNamespaceUrl(ns.url, itemName);
      const manifestRes = await fetch(manifestUrl, {
        headers: { accept: "application/json", "user-agent": "t3extensions-registry-ci/1.0" },
        redirect: "follow",
      });
      if (!manifestRes.ok) {
        throw new Error(
          `${expectedFile}: failed to fetch ${manifestUrl} (HTTP ${manifestRes.status}).`,
        );
      }
      const parsed = await manifestRes.json();
      validateFrontendManifest(parsed, manifestUrl, { owner: prAuthor, submission: true });
      if (parsed.name !== itemName) {
        throw new Error(`${manifestUrl}: manifest name "${parsed.name}" must match "${itemName}".`);
      }

      if (parsed.install.type === "llms") {
        const res = await fetch(parsed.install.url, {
          headers: { "user-agent": "t3extensions-registry-ci/1.0" },
          redirect: "follow",
        });
        if (!res.ok) {
          throw new Error(
            `${manifestUrl}: external llms.txt failed with HTTP ${res.status} (${parsed.install.url}).`,
          );
        }
        console.log(`Verified @${prAuthor}/${itemName} [llms]: ${parsed.install.url}`);
        continue;
      }

      const targets = [
        { label: "default", url: parsed.install.url, sha256: parsed.install.sha256 },
        ...Object.entries(parsed.install.builds ?? {}).map(([ver, entry]) => ({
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
        const archivePath = NodePath.join(tmp, `${prAuthor}--${itemName}--${safeLabel}${ext}`);
        NodeFS.writeFileSync(archivePath, bytes);
        const fileCount = inspectArchive(archivePath);
        console.log(
          `Verified @${prAuthor}/${itemName} [${target.label}]: ${fileCount} files, ${(bytes.byteLength / (1024 * 1024)).toFixed(2)} MB, SHA-256 matched.`,
        );
      }
    }
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
