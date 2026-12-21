import assert from "node:assert/strict";
import test from "node:test";
import { validateListing } from "./validate.mjs";

const listing = {
  slug: "alex/workspace",
  kind: "frontend",
  trust: "frontend",
  name: "Workspace",
  tagline: "Work across projects.",
  description: "Organize your projects and threads.",
  author: { name: "alex", handle: "@alex", twitter: "@alex_dev", url: "https://github.com/alex" },
  t3Versions: ["0.1.17"],
  tags: ["frontend"],
  repo: "https://github.com/alex/workspace",
  install: { type: "url", url: "https://example.com/workspace.zip", sha256: "a".repeat(64) },
  screenshots: [{ src: "https://example.com/shot.png", alt: "Workspace sidebar" }],
  updatedAt: "2026-12-21",
};

test("submission validation requires safe links, credit, screenshots and a verified download", () => {
  validateListing(listing, "fixture", { submission: true });
  for (const patch of [
    { slug: "../foo" },
    { slug: "someone-else/workspace" },
    { repo: "http://example.com" },
    { trust: "native" },
    { verified: true },
    { author: { ...listing.author, twitter: "@not/a/handle" } },
    { screenshots: [] },
    { screenshots: Array(5).fill(listing.screenshots[0]) },
    { screenshots: [{ src: "data:text/html;base64,AAAA", alt: "test" }] },
    { install: { type: "source" } },
    { install: { ...listing.install, sha256: "" } },
  ])
    assert.throws(() => validateListing({ ...listing, ...patch }, "fixture", { submission: true }));
});
