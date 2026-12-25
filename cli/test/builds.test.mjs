import assert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import test from "node:test";
import { detectT3Versions, selectBuild, selectBuildFor } from "../src/registry.mjs";

const build = (name) => ({ url: `https://example.com/${name}.tar.gz`, sha256: name });
const manifest = {
  t3Versions: ["0.1.17", "0.1.18-nightly.20261225.6774"],
  install: {
    ...build("stable"),
    builds: {
      "0.1.18-nightly.*": build("nightly"),
      "0.1.17": build("stable"),
      "0.1.18-nightly.20261225.6774": build("exact"),
    },
  },
};

test("a build that names the version wins over a pattern, and a pattern over the default", () => {
  assert.equal(selectBuild(manifest, "0.1.18-nightly.20261225.6774").sha256, "exact");
  assert.equal(selectBuild(manifest, "v0.1.18-nightly.20261230.7000").sha256, "nightly");
  assert.equal(selectBuild(manifest, "0.1.17").sha256, "stable");
  const other = selectBuild(manifest, "0.1.18");
  assert.equal(other.sha256, "stable");
  assert.equal(other.exact, false);
});

test("with several T3 Code apps, one the listing was made for is enough", () => {
  const both = selectBuildFor(manifest, ["0.1.18-nightly.20261230.7000", "0.1.17"]);
  assert.equal(both.sha256, "nightly");
  assert.equal(both.installed, "0.1.18-nightly.20261230.7000");
  const old = { t3Versions: ["0.1.17"], install: build("old") };
  assert.equal(selectBuildFor(old, ["0.1.18-nightly.1", "0.1.17"]).compatible, true);
  assert.equal(selectBuildFor(old, ["0.1.18-nightly.1"]).compatible, false);
  assert.equal(selectBuildFor(old, []).compatible, true);
});

test("T3 Code is found under the names it is installed with", { skip: process.platform !== "darwin" }, (t) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3ext-apps-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  for (const [app, version] of [
    ["T3 Code (Beta).app", "0.1.17"],
    ["T3 Code (Nightly).app", "0.1.18-nightly.20261225.6774"],
  ]) {
    NodeFS.mkdirSync(NodePath.join(dir, app, "Contents"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(dir, app, "Contents/Info.plist"),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`,
    );
  }
  assert.deepEqual(detectT3Versions({}, dir), ["0.1.18-nightly.20261225.6774", "0.1.17"]);
  assert.deepEqual(detectT3Versions({ T3_VERSION: "0.1.16" }, dir), ["0.1.16"]);
});
