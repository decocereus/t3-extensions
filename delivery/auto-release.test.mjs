import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { plan } from "./auto-release.mjs";
import { repo } from "../scripts/upstream-lib.mjs";

const baseline = { repo, tag: "v0.1.17-nightly.20261215.6253", commit: "a".repeat(40) };
const newer = "v0.1.17-nightly.20261216.6300";
const stable = "v0.1.17";
const revision = "b".repeat(40);
const row = (tag, sha = baseline.commit) => sha + "\trefs/tags/" + tag;
const refs = [
  baseline.tag,
  newer,
  stable,
  "v0.1.16",
  "v0.1.17-rc.1",
  "v0.1.17-nightly.20261214.6240",
  "v1.2.3.bad",
]
  .map((t) => row(t))
  .join("\n");
const record = (tag, rev = revision) => ({
  tag,
  commit: baseline.commit,
  companion: { revision: rev },
});
const run = (overrides = {}) =>
  plan({ baseline, revision, refs, releases: [], ...overrides }).map((p) => p.tag);
test("discover stable and Nightly releases, including gaps after sleep, without historical tags", () => {
  assert.deepEqual(run().sort(), [baseline.tag, newer, stable].sort());
  assert.deepEqual(run({ releases: [record(stable), record(newer), record(baseline.tag)] }), []);
  assert.deepEqual(
    run({ releases: [record(stable), record(newer, "c"), record(baseline.tag, "c")] }),
    [newer],
  );
});
test("a broken release is deferred and does not block other targets", () => {
  const retry = { [newer]: { revision, after: 10 } };
  assert(!run({ retry, now: 9 }).includes(newer));
  assert(run({ retry, now: 9 }).includes(stable));
  assert(run({ retry, now: 10 }).includes(newer));
  assert(run({ retry, now: 9, revision: "c" }).includes(newer));
});
test("resolve annotated tags and stop on missing or moved release refs", () => {
  assert.throws(() => run({ refs: row(newer) }), /missing or moved/);
  const peeled = "d".repeat(40);
  const annotated = refs + "\n" + row(newer + "^{}", peeled);
  assert.equal(
    plan({ refs: annotated, baseline, revision, releases: [] }).find((p) => p.tag === newer).commit,
    peeled,
  );
  assert.throws(() => run({ refs: annotated, releases: [record(newer)] }), /tag moved/);
});
test("hosted workflows require an explicit manual dispatch", () => {
  for (const file of ["frontend", "extensions"]) {
    const yaml = readFileSync(
      new URL("../.github/workflows/" + file + ".yml", import.meta.url),
      "utf8",
    );
    assert.match(yaml, /^  workflow_dispatch:/m);
    assert.doesNotMatch(yaml, /^  (?:schedule|push|pull_request):/m);
  }
});
