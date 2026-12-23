import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyResult } from "../scripts/merge-listings.mjs";
import scheduler from "../scheduler/worker.mjs";
import { applyReport } from "../scripts/report-listings.mjs";
import { reviewPull } from "../scripts/review-listings.mjs";
import { readNamespaces } from "../scripts/listings.mjs";
import { syncListings } from "../scripts/sync-listings.mjs";
import { checkDownloads, download } from "../scripts/verify-install.mjs";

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
  user: { login: "Alex", id: 42 },
};
const added = { filename: "registry/namespaces/alex.json", status: "added", sha: "blob" };

function review({ files = [added], ns = namespace, created = "2020-01-01", verify = async () => {}, blocked = {}, ...changes } = {}) {
  const api = async (path) => {
    if (path.includes("/files")) return files;
    if (path.startsWith("/users/")) return { created_at: created };
    return { content: Buffer.from(typeof ns === "string" ? ns : JSON.stringify(ns)).toString("base64") };
  };
  return reviewPull({ ...pull, ...changes }, { api, verify, blocked, now });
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
    const run = (options) => syncListings({ namespaces, manifestsDir, fetchLive, verify: async () => {}, check: async () => {}, ...options });

    assert.deepEqual((await run()).updated, ["@alex/workspace"]);
    const verify = async () => { throw new Error("SHA-256 mismatch"); };
    assert.deepEqual(await run({ verify }), { listed: ["@alex/workspace"], updated: [], removed: [], failed: [] });
    const check = async () => { throw new Error("HTTP 404"); };
    assert.equal((await run({ check })).failed[0].temporary, false);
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

test("a blocked author can't be merged after renaming the account, and their listings are dropped", async () => {
  const verify = async () => assert.fail("blocked PRs must not be downloaded");
  assert.equal((await review({ blocked: { alex: 1 }, verify })).status, "blocked");
  assert.equal((await review({ blocked: { "old-name": 42 }, verify })).status, "blocked");
  assert.equal((await review({ blocked: { someone: 7 } })).status, "approved");
  const owners = (blocked) => readNamespaces(undefined, blocked).map((ns) => ns.owner);
  assert.ok(owners({}).includes("decocereus"));
  assert.ok(!owners({ decocereus: 1 }).includes("decocereus"));
});

test("only failures the author can fix count as broken", async (t) => {
  const reply = (status, body = "x") => t.mock.method(globalThis, "fetch", async () => new Response(body, { status }));
  const failure = (promise) => promise.then(() => null, (error) => Boolean(error.temporary));
  const url = "https://example.com/a.tar.gz";
  for (const [status, temporary] of [[200, null], [404, false], [410, false], [403, true], [429, true], [503, true]]) {
    reply(status);
    assert.equal(await failure(download(url)), temporary, `HTTP ${status}`);
  }
  const install = { url: "https://example.com/new", builds: { "0.1.17": { url } } };
  reply(503);
  assert.equal(await failure(checkDownloads({ install })), null);
  t.mock.method(globalThis, "fetch", async (target) => new Response(null, { status: target === url ? 404 : 200 }));
  assert.equal(await failure(checkDownloads({ install })), false);
  t.mock.method(globalThis, "fetch", async () => { throw new TypeError("fetch failed"); });
  assert.equal(await failure(download(url)), true);
  assert.equal(await failure(checkDownloads({ install })), true);
});

test("each broken listing gets one issue that closes when it works again", async () => {
  let issues = [];
  let calls = [];
  const api = async (path, { method = "GET", body } = {}) => {
    if (method === "GET") return issues;
    calls.push({ path, method, body });
    return {};
  };
  const ref = "@alex/workspace";
  const report = async (failed, listed = [ref]) => {
    calls = [];
    await applyReport({ listed, failed }, api);
    return calls;
  };
  const broken = { ref, message: "HTTP 404 ``` @team", temporary: false };

  assert.equal((await report([{ ...broken, temporary: true }])).length, 0);
  const [created] = await report([broken]);
  assert.equal(created.path, "/issues");
  assert.match(created.body.body, /^<!-- [^\n]+ -->\n@alex,/);
  assert.equal(created.body.body.match(/```/g).length, 2);

  issues = [
    { number: 3, body: created.body.body, user: { login: "github-actions[bot]" } },
    { number: 4, body: created.body.body, user: { login: "someone" } },
  ];
  assert.equal((await report([broken])).length, 0);
  assert.equal((await report([{ ...broken, temporary: true, message: "timeout" }])).length, 0);
  assert.deepEqual((await report([{ ...broken, message: "SHA-256 mismatch" }])).map((c) => [c.method, c.path]), [["PATCH", "/issues/3"]]);
  assert.deepEqual((await report([])).map((c) => c.path), ["/issues/3/comments", "/issues/3"]);
  assert.match((await report([], []))[0].body.body, /removed/);
});

test("the timer starts the registry workflow on main and fails loudly when GitHub refuses", async (t) => {
  let status = 204;
  const { mock } = t.mock.method(globalThis, "fetch", async () => new Response(null, { status }));
  await scheduler.scheduled({}, { GITHUB_TOKEN: "token" });
  const [url, options] = mock.calls[0].arguments;
  assert.match(url, /decocereus\/t3-extensions\/actions\/workflows\/registry\.yml\/dispatches$/);
  assert.equal(options.headers.authorization, "Bearer token");
  assert.deepEqual(JSON.parse(options.body), { ref: "main" });
  status = 401;
  await assert.rejects(scheduler.scheduled({}, { GITHUB_TOKEN: "expired" }), /HTTP 401/);
});
