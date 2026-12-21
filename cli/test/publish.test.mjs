import assert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import test from "node:test";
import { validateListing } from "../../registry/validate.mjs";
import { runPublish } from "../src/publish.mjs";

function tempDir(t) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3ext-publish-test-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("publish dry-run packs dist, computes sha256, and emits a valid registry submission", async (t) => {
  const dir = tempDir(t);
  const dist = NodePath.join(dir, "dist");
  NodeFS.mkdirSync(dist);
  NodeFS.writeFileSync(NodePath.join(dist, "index.html"), "<!doctype html><h1>Profiles</h1>");

  const result = await runPublish({
    target: dist,
    name: "Workspace Profiles",
    summary: "Switch between workspace profiles in T3 Code.",
    t3Version: "0.1.17",
    github: "alice",
    repo: "https://github.com/alice/t3-profiles",
    tags: "profiles,layout",
    screenshots: ["https://example.com/preview.webp"],
    dryRun: true,
    out: () => {},
  });

  assert.equal(result.slug, "alice/workspace-profiles");
  assert.equal(result.filename, "alice--workspace-profiles.json");
  assert.match(result.sha256, /^[a-f0-9]{64}$/);
  assert.doesNotThrow(() => validateListing(result.listing, result.filename, { submission: true }));
});

test("publish refuses directories containing studio-connect.json or missing index.html", async (t) => {
  const dir = tempDir(t);
  const leaky = NodePath.join(dir, "leaky");
  NodeFS.mkdirSync(leaky);
  NodeFS.writeFileSync(NodePath.join(leaky, "index.html"), "<!doctype html>");
  NodeFS.writeFileSync(NodePath.join(leaky, "studio-connect.json"), '{"url":"secret"}');

  await assert.rejects(
    runPublish({
      target: leaky,
      name: "Leaky",
      summary: "Should fail safety check.",
      t3Version: "0.1.17",
      github: "alice",
      repo: "https://github.com/alice/leaky",
      screenshots: ["https://example.com/preview.webp"],
      dryRun: true,
      out: () => {},
    }),
    /private file "studio-connect\.json"/,
  );

  const empty = NodePath.join(dir, "empty");
  NodeFS.mkdirSync(empty);
  await assert.rejects(
    runPublish({
      target: empty,
      name: "Empty",
      summary: "Missing entry file.",
      t3Version: "0.1.17",
      github: "alice",
      repo: "https://github.com/alice/empty",
      screenshots: ["https://example.com/preview.webp"],
      dryRun: true,
      out: () => {},
    }),
    /does not contain index\.html/,
  );
});
