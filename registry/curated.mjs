import { readFileSync, readdirSync } from "node:fs";
import { CURATED_NAMESPACE, validateFrontendManifest } from "./validate.mjs";

// The CLI already resolves index-only listings. Never register an author's namespace for them.
const directory = new URL("./curated/", import.meta.url);
const source = "https://raw.githubusercontent.com/decocereus/t3-extensions/main/registry/curated/";

export function validateCurated(item, file) {
  validateFrontendManifest(item, file);
  function check(condition, message) {
    if (!condition) throw new Error(`${file}: ${message}`);
  }

  check(file === `${item.name}.json`, "Filename must match the frontend name.");
  const match = item.repo.match(/^https:\/\/github\.com\/([\w-]+)\/([\w.-]+)\/tree\/([a-f0-9]{40})$/);
  check(match && new URL(item.repo).href === item.repo, "Pin the source repository to a GitHub commit.");
  const [, owner, repo, revision] = match;
  const github = `https://github.com/${owner}`;
  check(item.author.handle === `@${owner}` && item.author.url === github, "Credit the GitHub owner.");
  const post = item.homepage?.match(/^https:\/\/x\.com\/(\w+)\/status\/(\d+)$/);
  check(post && item.author.twitter === `@${post[1]}`, "Link to the credited creator’s post.");
  const project = `${github}/${repo}`;
  if (item.install.type === "llms") {
    const { url, builds } = item.install;
    check(
      !builds && new URL(url).href === url && url.startsWith(`${project}/blob/${revision}/`) && url.endsWith(".md"),
      "Use the author’s setup guide at the pinned revision.",
    );
  } else {
    const prefix = `${project}/releases/download/`;
    for (const { url } of [item.install, ...Object.values(item.install.builds ?? {})]) {
      check(
        url.startsWith(prefix) && new URL(url).href === url &&
          /^(?!latest\/)[\w.-]+\/[\w.-]+\.(zip|tgz|tar\.gz)$/.test(url.slice(prefix.length)),
        "Link to a versioned release archive in the credited repository.",
      );
    }
    if (item.install.builds) {
      const versions = Object.keys(item.install.builds);
      check(versions.length === item.t3Versions.length && versions.every((v) => item.t3Versions.includes(v)),
        "List every version with its matching build.");
    }
  }
  for (const { src } of item.screenshots ?? []) {
    check(/^https:\/\/t3extensions\.com\/previews\/[a-z0-9-]+\.png$/.test(src), "Use a local preview.");
  }
  return `${project}/blob/${revision}/LICENSE`;
}

export function curatedListings() {
  return readdirSync(directory).filter((file) => file.endsWith(".json")).sort().map((file) => {
    const { $schema, ...item } = JSON.parse(readFileSync(new URL(file, directory), "utf8"));
    const licenseUrl = validateCurated(item, file);
    const slug = `${CURATED_NAMESPACE.slice(1)}/${item.name}`;
    return {
      ...item,
      slug,
      ref: `@${slug}`,
      namespace: CURATED_NAMESPACE,
      kind: "frontend",
      trust: "frontend",
      manifestUrl: source + file,
      curated: { license: "MIT", licenseUrl },
      highlights: item.highlights ?? [],
      screenshots: (item.screenshots ?? []).map(({ src, alt }) => ({ src: new URL(src).pathname, alt })),
    };
  });
}
