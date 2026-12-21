import assert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import test from "node:test";
import { validateFrontendManifest, validateNamespace } from "../../registry/validate.mjs";
import { runInit, runPublish } from "../src/publish.mjs";

function tempDir(t) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3ext-publish-test-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("init writes a valid t3frontend manifest and preserves previous T3-version builds", async (t) => {
  const dir = tempDir(t);
  const dist = NodePath.join(dir, "dist");
  NodeFS.mkdirSync(dist);
  NodeFS.writeFileSync(NodePath.join(dist, "index.html"), "<!doctype html><h1>Profiles</h1>");

  const first = await runInit({
    target: dist,
    title: "Workspace Profiles",
    summary: "Switch between workspace profiles in T3 Code.",
    t3Version: "0.1.17",
    github: "alice",
    repo: "https://github.com/alice/t3-profiles",
    releaseUrl: "https://github.com/alice/t3-profiles/releases/download/v0.1.0/workspace-profiles.tar.gz",
    tags: "profiles,layout",
    screenshots: ["https://example.com/preview.webp"],
    cwd: dir,
    out: () => {},
  });

  assert.equal(first.slug, "alice/workspace-profiles");
  assert.equal(first.ref, "@alice/workspace-profiles");
  assert.equal(
    first.rawUrl,
    "https://raw.githubusercontent.com/alice/t3-profiles/main/t3/workspace-profiles.json",
  );
  assert.match(first.sha256, /^[a-f0-9]{64}$/);
  assert.equal(NodeFS.existsSync(NodePath.join(dir, "t3/workspace-profiles.json")), true);
  assert.doesNotThrow(() =>
    validateFrontendManifest(first.manifest, first.manifestFile, {
      owner: "alice",
      submission: true,
    }),
  );

  // Re-run init for a newer T3 version: old version must stay in install.builds
  NodeFS.writeFileSync(NodePath.join(dist, "index.html"), "<!doctype html><h1>Profiles v2</h1>");
  const second = await runInit({
    target: dist,
    title: "Workspace Profiles",
    summary: "Switch between workspace profiles in T3 Code.",
    t3Version: "0.1.18",
    github: "alice",
    repo: "https://github.com/alice/t3-profiles",
    releaseUrl: "https://github.com/alice/t3-profiles/releases/download/v0.2.0/workspace-profiles.tar.gz",
    tags: "profiles,layout",
    screenshots: ["https://example.com/preview.webp"],
    cwd: dir,
    out: () => {},
  });

  assert.deepEqual(second.manifest.t3Versions, ["0.1.18", "0.1.17"]);
  assert.equal(second.manifest.install.builds["0.1.17"].sha256, first.sha256);
  assert.equal(second.manifest.install.builds["0.1.18"].sha256, second.sha256);
  assert.doesNotThrow(() =>
    validateFrontendManifest(second.manifest, second.manifestFile, {
      owner: "alice",
      submission: true,
    }),
  );
});

test("publish dry-run emits valid manifest and namespace registration entry", async (t) => {
  const dir = tempDir(t);
  const dist = NodePath.join(dir, "dist");
  NodeFS.mkdirSync(dist);
  NodeFS.writeFileSync(NodePath.join(dist, "index.html"), "<!doctype html><h1>Profiles</h1>");

  const result = await runPublish({
    target: dist,
    title: "Workspace Profiles",
    summary: "Switch between workspace profiles in T3 Code.",
    t3Version: "0.1.18",
    github: "alice",
    repo: "https://github.com/alice/t3-profiles",
    tags: "profiles,layout",
    screenshots: ["https://example.com/preview.webp"],
    cwd: dir,
    dryRun: true,
    out: () => {},
  });

  assert.equal(result.namespace, "@alice");
  assert.equal(
    result.namespaceEntry.url,
    "https://raw.githubusercontent.com/alice/t3-profiles/main/t3/{name}.json",
  );
  assert.deepEqual(result.namespaceEntry.items, ["workspace-profiles"]);
  assert.doesNotThrow(() => validateNamespace(result.namespaceEntry, "alice.json"));
  assert.doesNotThrow(() =>
    validateFrontendManifest(result.manifest, "workspace-profiles.json", {
      owner: "alice",
      submission: true,
    }),
  );
});

test("init refuses directories containing studio-connect.json or missing index.html", async (t) => {
  const dir = tempDir(t);
  const leaky = NodePath.join(dir, "leaky");
  NodeFS.mkdirSync(leaky);
  NodeFS.writeFileSync(NodePath.join(leaky, "index.html"), "<!doctype html>");
  NodeFS.writeFileSync(NodePath.join(leaky, "studio-connect.json"), '{"url":"secret"}');

  await assert.rejects(
    runInit({
      target: leaky,
      title: "Leaky",
      summary: "Should fail safety check.",
      t3Version: "0.1.18",
      github: "alice",
      repo: "https://github.com/alice/leaky",
      screenshots: ["https://example.com/preview.webp"],
      cwd: dir,
      dryRun: true,
      out: () => {},
    }),
    /private file "studio-connect\.json"/,
  );

  const empty = NodePath.join(dir, "empty");
  NodeFS.mkdirSync(empty);
  await assert.rejects(
    runInit({
      target: empty,
      title: "Empty",
      summary: "Missing entry file.",
      t3Version: "0.1.18",
      github: "alice",
      repo: "https://github.com/alice/empty",
      screenshots: ["https://example.com/preview.webp"],
      cwd: dir,
      dryRun: true,
      out: () => {},
    }),
    /does not contain index\.html/,
  );
});
