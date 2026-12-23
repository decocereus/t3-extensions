import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { resolveNamespaceUrl, validateFrontendManifest, validateNamespace } from "../registry/validate.mjs";
import { download, verifyInstall } from "./verify-install.mjs";

const root = NodePath.join(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const MANIFEST_BYTES = 1024 * 1024;
const LISTING_TIMEOUT = 5 * 60_000;

export const namespacesDir = NodePath.join(root, "registry/namespaces");
export const manifestsDir = NodePath.join(root, "registry/manifests");

// Maps blocked GitHub usernames to account IDs. The ID still matches if the account is renamed.
export function readBlocked() {
  return JSON.parse(NodeFS.readFileSync(NodePath.join(root, "registry/blocked.json"), "utf8"));
}

export function readNamespaces(dir = namespacesDir, blocked = readBlocked()) {
  return NodeFS.readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((file) => {
      const ns = JSON.parse(NodeFS.readFileSync(NodePath.join(dir, file), "utf8"));
      validateNamespace(ns, file);
      const owner = ns.namespace.slice(1);
      if (file !== `${owner}.json`) {
        throw new Error(`${file}: filename must match namespace (${owner}.json).`);
      }
      return { ...ns, owner };
    })
    .filter((ns) => !Object.hasOwn(blocked, ns.owner));
}

export async function fetchManifest(ns, itemName) {
  const url = resolveNamespaceUrl(ns.url, itemName);
  // This repository's own manifests come from the checkout, so a push never reads a cached copy.
  if (url === `https://raw.githubusercontent.com/decocereus/t3-extensions/main/t3/${itemName}.json`) {
    return JSON.parse(NodeFS.readFileSync(NodePath.join(root, "t3", `${itemName}.json`), "utf8"));
  }
  const bytes = await download(url, { maxBytes: MANIFEST_BYTES, signal: AbortSignal.timeout(30_000) });
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error(`${url}: expected a JSON manifest.`);
  }
}

// Checks the manifest, then downloads every archive it names and checks hash and contents.
export async function verifyManifest(ns, itemName, manifest) {
  const manifestUrl = resolveNamespaceUrl(ns.url, itemName);
  const owner = ns.namespace.slice(1);
  validateFrontendManifest(manifest, manifestUrl, { owner, submission: true });
  if (manifest.name !== itemName) {
    throw new Error(`${manifestUrl}: manifest name "${manifest.name}" must match "${itemName}".`);
  }
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3ext-listing-"));
  try {
    await verifyInstall(
      { install: manifest.install, ref: `${ns.namespace}/${itemName}`, manifestUrl },
      tmp,
      AbortSignal.timeout(LISTING_TIMEOUT),
    );
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }
}
