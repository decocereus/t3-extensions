// Copies each author's live manifest into registry/manifests once it passes every check.
// A broken or missing manifest keeps the last verified copy, so one author can't break the site.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import {
  fetchManifest,
  manifestsDir as defaultManifestsDir,
  readNamespaces,
  verifyManifest,
} from "./listings.mjs";

export async function syncListings({
  namespaces = readNamespaces(),
  manifestsDir = defaultManifestsDir,
  fetchLive = fetchManifest,
  verify = verifyManifest,
} = {}) {
  const updated = [];
  const removed = [];
  const failed = [];
  const expected = new Set();

  for (const ns of namespaces) {
    for (const itemName of ns.items) {
      const ref = `${ns.namespace}/${itemName}`;
      const file = NodePath.join(manifestsDir, ns.owner, `${itemName}.json`);
      expected.add(file);
      try {
        const live = await fetchLive(ns, itemName);
        const next = JSON.stringify(live, null, 2) + "\n";
        if (NodeFS.existsSync(file) && NodeFS.readFileSync(file, "utf8") === next) continue;
        await verify(ns, itemName, live);
        NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
        NodeFS.writeFileSync(file, next);
        updated.push(ref);
      } catch (error) {
        failed.push({ ref, message: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  const saved = NodeFS.existsSync(manifestsDir)
    ? NodeFS.readdirSync(manifestsDir, { recursive: true }).filter((name) => name.endsWith(".json"))
    : [];
  for (const name of saved) {
    const file = NodePath.join(manifestsDir, name);
    if (expected.has(file)) continue;
    NodeFS.rmSync(file);
    removed.push(`@${name.replaceAll(NodePath.sep, "/").replace(/\.json$/, "")}`);
  }
  return { updated, removed, failed };
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  const { updated, removed, failed } = await syncListings();
  for (const { ref, message } of failed) {
    console.log(`::warning title=${ref} kept at its last verified version::${message.replace(/\s+/g, " ")}`);
  }
  const summary = [...updated.map((ref) => `update ${ref}`), ...removed.map((ref) => `remove ${ref}`)];
  console.log(summary.length ? summary.join("\n") : "Every listing is current.");
}
