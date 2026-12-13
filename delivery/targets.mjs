import { execFileSync } from "node:child_process";
import { readJSON, repo, versionOf } from "../scripts/upstream-lib.mjs";
const pinned = versionOf(readJSON("integration/upstream.json").tag);
const targets = new Set([
  process.env.REQUESTED_VERSION ? versionOf(process.env.REQUESTED_VERSION) : pinned,
]);
if (process.env.GITHUB_EVENT_NAME === "schedule") {
  const tags = execFileSync(
    "git",
    ["ls-remote", "--tags", "--refs", "--sort=-v:refname", repo, "refs/tags/v*"],
    { encoding: "utf8", timeout: 60000 },
  )
    .trim()
    .split("\n")
    .map((line) => line.split("refs/tags/v")[1]);
  for (const channel of [/^\d+\.\d+\.\d+$/, /^\d+\.\d+\.\d+-nightly\.\d+\.\d+$/]) {
    const tag = tags.find((tag) => channel.test(tag));
    if (tag) targets.add(versionOf(tag));
  }
}
// Until the operator upgrades the Worker, it only serves v1 paths, so never ask it about v2.
const feedReady = process.env.T3_V2_FEED_READY === "true";
const needed = [];
for (const version of targets) {
  if (
    !feedReady ||
    execFileSync(process.execPath, ["delivery/release.mjs", "needed", version], {
      encoding: "utf8",
    }).trim() === "missing"
  )
    needed.push(version);
}
console.log(JSON.stringify(needed));
