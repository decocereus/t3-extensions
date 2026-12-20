import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const root = NodePath.join(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const listingsDir = NodePath.join(root, "registry/listings");
const publicOut = NodePath.join(root, "site/public/registry.json");
const dataOut = NodePath.join(root, "site/src/data/registry.json");
const llmsOut = NodePath.join(root, "site/public/llms.txt");

const SLUG = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9.-]{0,63}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const KINDS = new Set(["frontend", "extension"]);
const TRUSTS = new Set(["frontend", "web", "native"]);
const INSTALL_TYPES = new Set(["github-release", "url", "t3ext", "bundled", "source"]);

function validateListing(raw, file) {
  if (!raw || typeof raw !== "object") throw new Error(`${file}: expected JSON object.`);
  if (!SLUG.test(raw.slug ?? "")) throw new Error(`${file}: invalid slug "${raw.slug}".`);
  if (!KINDS.has(raw.kind)) throw new Error(`${file}: invalid kind "${raw.kind}".`);
  if (!TRUSTS.has(raw.trust)) throw new Error(`${file}: invalid trust "${raw.trust}".`);
  if (typeof raw.name !== "string" || !raw.name.trim()) throw new Error(`${file}: missing name.`);
  if (typeof raw.tagline !== "string" || raw.tagline.length < 4) {
    throw new Error(`${file}: missing tagline.`);
  }
  if (typeof raw.description !== "string" || raw.description.length < 10) {
    throw new Error(`${file}: missing description.`);
  }
  if (typeof raw.repo !== "string" || !raw.repo.startsWith("https://")) {
    throw new Error(`${file}: repo must be an HTTPS URL.`);
  }
  if (!Array.isArray(raw.t3Versions) || raw.t3Versions.length === 0) {
    throw new Error(`${file}: t3Versions must be a non-empty array.`);
  }
  if (!Array.isArray(raw.tags) || raw.tags.length === 0) {
    throw new Error(`${file}: tags must be a non-empty array.`);
  }
  if (!raw.install || !INSTALL_TYPES.has(raw.install.type)) {
    throw new Error(`${file}: invalid install.type.`);
  }
  if (raw.install.url && !raw.install.url.startsWith("https://")) {
    throw new Error(`${file}: install.url must use HTTPS.`);
  }
  if (raw.install.sha256 && !SHA256.test(raw.install.sha256)) {
    throw new Error(`${file}: install.sha256 must be 64 lowercase hex characters.`);
  }
  if (!DATE.test(raw.updatedAt ?? "")) {
    throw new Error(`${file}: updatedAt must be YYYY-MM-DD.`);
  }

  const { $schema: _schema, ...clean } = raw;
  return {
    featured: false,
    verified: false,
    highlights: [],
    screenshots: [],
    ...clean,
  };
}

export function buildRegistry() {
  const files = NodeFS.readdirSync(listingsDir)
    .filter((name) => name.endsWith(".json"))
    .sort();
  const seen = new Set();
  const listings = [];

  for (const file of files) {
    const full = NodePath.join(listingsDir, file);
    const parsed = JSON.parse(NodeFS.readFileSync(full, "utf8"));
    const item = validateListing(parsed, file);
    if (seen.has(item.slug)) throw new Error(`Duplicate registry slug: ${item.slug}`);
    seen.add(item.slug);
    listings.push(item);
  }

  listings.sort((a, b) => {
    if (a.featured !== b.featured) return a.featured ? -1 : 1;
    if (a.kind !== b.kind) return a.kind === "frontend" ? -1 : 1;
    return a.slug.localeCompare(b.slug);
  });

  const payload = {
    schemaVersion: 1,
    site: "https://t3extensions.com",
    generatedAt: new Date().toISOString().slice(0, 10),
    listings,
  };

  for (const target of [publicOut, dataOut]) {
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, JSON.stringify(payload, null, 2) + "\n");
  }

  const llms = [
    "# T3 Extensions (t3extensions.com)",
    "",
    "> Community directory and CLI (`npx t3extensions`) for T3 Code custom frontends and composable extensions.",
    "",
    "## How T3 Code Custom Frontends Work",
    "- T3 Code desktop accepts either a local build folder containing `index.html` or a signed private-network URL (`localhost`, `*.localhost`, `.ts.net`, `.lan`) via View -> Use Custom Frontend.",
    "- `npx t3extensions use <owner/name>` downloads and verifies a prebuilt custom frontend into `~/.t3-extensions/active`, writing `index.html` last so T3 Code reloads automatically.",
    "- `npx t3extensions use <https-archive-url>` lets users install any custom frontend bundle URL directly.",
    "- `npx t3extensions serve` runs a local ML-DSA-44 signed server at `http://t3extensions.localhost:5733` speaking T3 Code's `t3code-frontend-v1` protocol.",
    "- `npx t3extensions add <owner/name>` installs composable `.t3ext` extensions for the T3 Extensions shell.",
    "",
    "## Links",
    "- Directory: https://t3extensions.com/",
    "- Machine-readable registry: https://t3extensions.com/registry.json",
    "- Documentation: https://t3extensions.com/docs",
    "- Submit a frontend or extension: https://t3extensions.com/submit",
    "",
    "## Current Listings",
    ...listings.map(
      (item) =>
        `- [${item.name}](https://t3extensions.com/${item.slug}) (${item.kind}, trust: ${item.trust}): ${item.tagline}`,
    ),
    "",
  ].join("\n");

  NodeFS.mkdirSync(NodePath.dirname(llmsOut), { recursive: true });
  NodeFS.writeFileSync(llmsOut, llms);
  return payload;
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  const result = buildRegistry();
  console.log(`Built registry with ${result.listings.length} listings.`);
}
