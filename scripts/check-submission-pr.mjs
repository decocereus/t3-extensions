// Deterministic safety gate for community namespace registration PRs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { verifyInstall } from "./verify-install.mjs";
import {
  resolveNamespaceUrl,
  validateFrontendManifest,
  validateNamespace,
} from "../registry/validate.mjs";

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

      await verifyInstall({ install: parsed.install, ref: `@${prAuthor}/${itemName}`, manifestUrl }, tmp);
    }
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
