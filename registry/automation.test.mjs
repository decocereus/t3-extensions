import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyResult } from "../scripts/merge-listings.mjs";
import { reviewPull } from "../scripts/review-listings.mjs";
import { syncListings } from "../scripts/sync-listings.mjs";

const now = Date.parse("2026-12-23T00:00:00Z");
const namespace = {
  namespace: "@alex",
  url: "https://raw.githubusercontent.com/alex/ui/main/t3/{name}.json",
  items: ["workspace"],
};
const pull = {
  number: 12,
  draft: false,
  base: { ref: "main" },
  head: { sha: "abc" },
  user: { login: "Alex" },
};
const added = { filename: "registry/namespaces/alex.json", status: "added", sha: "blob" };

function review({ files = [added], ns = namespace, created = "2020-01-01", verify = async () => {}, ...changes } = {}) {
  const api = async (path) => {
    if (path.includes("/files")) return files;
    if (path.startsWith("/users/")) return { created_at: created };
    return { content: Buffer.from(typeof ns === "string" ? ns : JSON.stringify(ns)).toString("base64") };
  };
  return reviewPull({ ...pull, ...changes }, { api, verify, now });
}

test("a verified PR that only edits its author's namespace is approved at the reviewed commit", async () => {
  assert.deepEqual(await review(), {
    number: 12, sha: "abc", owner: "alex", status: "approved", items: ["workspace"],
  });
});

test("PRs that change anything else, claim another name or fail verification are never approved", async () => {
  const code = { filename: "scripts/review-listings.mjs", status: "modified", sha: "x" };
  for (const changes of [
    { files: [added, code] },
    { files: [{ ...added, filename: "registry/namespaces/decocereus.json" }] },
    { files: [{ ...added, status: "removed" }] },
    { files: [{ ...added, status: "renamed" }] },
    { ns: { ...namespace, namespace: "@decocereus" } },
    { ns: "../../t3/focus.json" },
    { verify: async () => { throw new Error("SHA-256 mismatch"); } },
  ]) {
    assert.equal((await review(changes)).status, "rejected", JSON.stringify(changes));
  }
  assert.equal(await review({ files: [code] }), null);
  assert.equal(await review({ draft: true }), null);
  assert.equal(await review({ base: { ref: "other" } }), null);
  assert.equal((await review({ created: "2026-12-10" })).status, "manual");
});

test("merges are pinned to the reviewed commit and each PR keeps one status comment", async () => {
  const calls = [];
  let comments = [];
  const api = async (path, { method = "GET", body } = {}) => {
    if (method === "GET") return comments;
    calls.push({ path, method, body });
    return {};
  };
  await applyResult({ number: 12, sha: "abc", owner: "alex", status: "approved", items: ["workspace"] }, api);
  assert.equal(calls[0].path, "/pulls/12/merge");
  assert.equal(calls[0].body.sha, "abc");
  assert.match(calls[1].body.body, /t3extensions\.com\/alex\/workspace/);

  calls.length = 0;
  const rejected = { number: 12, sha: "abc", owner: "alex", status: "rejected", message: "bad ``` @team" };
  await applyResult(rejected, api);
  assert.equal(calls.length, 1);
  const { body } = calls[0].body;
  assert.equal(body.match(/```/g).length, 2);
  comments = [{ id: 7, user: { login: "github-actions[bot]" }, body }];
  await applyResult(rejected, api);
  assert.equal(calls.length, 1);
  await applyResult({ ...rejected, message: "other" }, api);
  assert.equal(calls[1].path, "/issues/comments/7");
});

test("sync saves verified updates, keeps the last good copy on failure and drops unlisted items", async () => {
  const manifestsDir = mkdtempSync(join(tmpdir(), "t3ext-sync-"));
  try {
    const file = join(manifestsDir, "alex", "workspace.json");
    const namespaces = [{ ...namespace, owner: "alex" }];
    let version = 1;
    const fetchLive = async () => ({ version });
    const run = (options) => syncListings({ namespaces, manifestsDir, fetchLive, verify: async () => {}, ...options });

    assert.deepEqual((await run()).updated, ["@alex/workspace"]);
    const verify = async () => { throw new Error("SHA-256 mismatch"); };
    assert.deepEqual(await run({ verify }), { updated: [], removed: [], failed: [] });
    version = 2;
    assert.equal((await run({ verify })).failed.length, 1);
    assert.equal((await run({ fetchLive: async () => { throw new Error("HTTP 404"); } })).failed.length, 1);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).version, 1);
    assert.deepEqual((await run()).updated, ["@alex/workspace"]);
    assert.deepEqual((await run({ namespaces: [] })).removed, ["@alex/workspace"]);
    assert.equal(existsSync(file), false);
  } finally {
    rmSync(manifestsDir, { recursive: true, force: true });
  }
});
