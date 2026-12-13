// The live Worker serves v1 paths until T3_V2_FEED_READY is true, and plugins/ can hold untrusted code.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { releasePath } from "../scripts/prebuilt.mjs";
import { readJSON, root, versionOf } from "../scripts/upstream-lib.mjs";

const read = (path) => readFileSync(join(root, path), "utf8");
const pinned = versionOf(readJSON(join(root, "integration/upstream.json")).tag);
const origin = "https://releases.invalid";
const stub = `globalThis.fetch = async (url) => {
  console.error("FETCH " + url);
  return new Response(null, { status: 404 });
};`;

function targets(ready, env = {}) {
  const base = { ...process.env };
  for (const name of ["GITHUB_EVENT_NAME", "REQUESTED_VERSION", "T3_V2_FEED_READY"])
    delete base[name];
  const result = spawnSync(process.execPath, ["delivery/targets.mjs"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...base,
      NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(stub),
      T3_RELEASE_ORIGIN: origin,
      T3_PUBLISH_TOKEN: "a".repeat(64),
      ...(ready === undefined ? {} : { T3_V2_FEED_READY: ready }),
      ...env,
    },
  });
  return { ...result, requests: result.stderr.match(/(?<=FETCH )\S+/g) ?? [] };
}

test("The live origin gets no v2 lookup until the feed is marked ready", () => {
  for (const ready of [undefined, "", "false", "1"]) {
    const result = targets(ready);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [pinned]);
    assert.deepEqual(result.requests, []);
  }
  const result = targets("true");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [pinned]);
  assert.deepEqual(result.requests, [origin + releasePath(pinned) + "manifest.json"]);
  // A ready flag without an origin is a mistake, not a reason to skip the feed.
  assert.notEqual(targets("true", { T3_RELEASE_ORIGIN: "" }).status, 0);
});

test("Every workflow step that holds the publish token waits for the ready flag", () => {
  for (const name of ["frontend", "extensions"]) {
    const steps = read(`.github/workflows/${name}.yml`).split(/\n {6}- /);
    const publishers = steps.filter((step) => step.includes("secrets.T3_PUBLISH_TOKEN"));
    assert.ok(publishers.length);
    for (const step of publishers)
      assert.match(
        step,
        step.includes("node delivery/targets.mjs")
          ? /T3_V2_FEED_READY: \$\{\{ vars\.T3_V2_FEED_READY \}\}/
          : /\n {8}if: vars\.T3_V2_FEED_READY == 'true'/,
      );
  }
});

test("npm test runs the trusted plugins and never another folder in plugins", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "t3-suite-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plugins = ["studio", "clips", "notes"].map((id) => `plugins/${id}/server`);
  for (const name of ["host", "delivery", ...plugins]) {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "a.test.mjs"), `console.log("RAN ${name}")`);
  }
  const env = { ...process.env, PATH: dirname(process.execPath) + delimiter + process.env.PATH };
  delete env.NODE_TEST_CONTEXT;
  const { scripts } = readJSON(join(root, "package.json"));
  const { stdout } = spawnSync(scripts.test, { cwd: dir, encoding: "utf8", shell: true, env });
  assert.deepEqual(stdout.match(/(?<=RAN )\S+/g)?.sort(), [
    "delivery",
    "host",
    "plugins/clips/server",
    "plugins/studio/server",
  ]);
  for (const file of ["scripts/check.mjs", "scripts/compile.mjs"])
    assert.doesNotMatch(read(file), /plugins\/\*/);
});
