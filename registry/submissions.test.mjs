import assert from "node:assert/strict";
import test from "node:test";
import { validateCurated } from "./curated.mjs";
import { CURATED_NAMESPACE, validateFrontendManifest, validateNamespace } from "./validate.mjs";

const namespace = {
  namespace: "@alex",
  url: "https://raw.githubusercontent.com/alex/t3-frontends/main/{name}.json",
  homepage: "https://github.com/alex/t3-frontends",
  items: ["workspace"],
};

const manifest = {
  name: "workspace",
  title: "Workspace",
  tagline: "Work across projects cleanly.",
  description: "Organize your projects and threads inside T3 Code.",
  author: { name: "Alex", handle: "@alex", twitter: "@alex_dev", url: "https://github.com/alex" },
  t3Versions: ["0.1.18"],
  tags: ["frontend", "workspace"],
  repo: "https://github.com/alex/t3-frontends",
  install: {
    type: "github-release",
    url: "https://github.com/alex/t3-frontends/releases/download/v1.0.0/workspace.tar.gz",
    sha256: "a".repeat(64),
  },
  screenshots: [{ src: "https://example.com/shot.webp", alt: "Workspace sidebar" }],
  updatedAt: "2026-12-21",
};

test("namespace validation enforces @owner, HTTPS {name}.json template, and unique items", () => {
  validateNamespace(namespace, "alex.json");
  for (const patch of [
    { namespace: "alex" },
    { namespace: CURATED_NAMESPACE },
    { url: "http://example.com/{name}.json" },
    { url: "https://example.com/static.json" },
    { url: "https://example.com/{name}.txt" },
    { items: [] },
    { items: ["workspace", "workspace"] },
    { items: ["../escape"] },
  ]) {
    assert.throws(() => validateNamespace({ ...namespace, ...patch }, "alex.json"));
  }
});

test("curation ties credit, guide, license and every archive to the reviewed repository", () => {
  const revision = "d".repeat(40);
  const item = {
    ...manifest,
    repo: `${manifest.repo}/tree/${revision}`,
    homepage: "https://x.com/alex_dev/status/1234",
    screenshots: [],
  };
  const validate = (changes) => validateCurated({ ...item, ...changes }, "workspace.json");
  assert.equal(validate({}), `${manifest.repo}/blob/${revision}/LICENSE`);
  const guide = { type: "llms", url: `${manifest.repo}/blob/${revision}/docs/README.md` };
  validate({ install: guide });
  const archive = { url: "https://example.org/release.zip", sha256: "e".repeat(64) };
  for (const changes of [
    { name: "another" },
    { repo: `${manifest.repo}/tree/main` },
    { author: { ...manifest.author, handle: "@another" } },
    { author: { ...manifest.author, url: "https://github.com/another" } },
    { homepage: "https://x.com/another/status/1234" },
    { install: { ...guide, url: guide.url.replace(revision, "main") } },
    { install: { ...guide, url: guide.url.replace("docs/", "../../") } },
    { install: { ...manifest.install, ...archive } },
    { install: { ...manifest.install, builds: { "0.1.18": archive } } },
    { install: { ...manifest.install, sha256: "" } },
    { screenshots: manifest.screenshots },
  ]) assert.throws(() => validate(changes));
});

test("frontend manifest validation enforces safe URLs, author ownership, screenshots, and checksums", () => {
  validateFrontendManifest(manifest, "workspace.json", { owner: "alex", submission: true });
  for (const patch of [
    { name: "../bad" },
    { repo: "http://example.com" },
    { author: { ...manifest.author, handle: "@someone-else" } },
    { author: { ...manifest.author, twitter: "@not/valid" } },
    { highlights: "A single sentence" },
    { highlights: Array(7).fill("A feature") },
    { highlights: [null] },
    { screenshots: [] },
    { screenshots: Array(5).fill(manifest.screenshots[0]) },
    { screenshots: [{ src: "data:text/html;base64,AAAA", alt: "bad" }] },
    { install: { type: "github-release", url: manifest.install.url, sha256: "" } },
    { install: { type: "url", url: "https://example.com/not-archive.txt", sha256: "a".repeat(64) } },
  ]) {
    assert.throws(() =>
      validateFrontendManifest({ ...manifest, ...patch }, "workspace.json", {
        owner: "alex",
        submission: true,
      }),
    );
  }
});
