// Runs from a dedicated publisher checkout. Only upstream T3 tags are discovered automatically.
import { execFileSync } from "node:child_process";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { authenticateCurrent, currentLimit, currentPath } from "../scripts/current.mjs";
import { readJSON, repo, root } from "../scripts/upstream-lib.mjs";
import { localRelease, publisherFeed, releaseRevision } from "./local-release.mjs";
import { requireCurrentSupport } from "./current.mjs";

const supported = /^v(\d+\.\d+\.\d+)(?:-nightly\.(\d{8})\.(\d+))?$/;
const compare = (a, b) => a.localeCompare(b, "en", { numeric: true });

export function plan({ refs, baseline, releases, revision, retry = {}, now = Date.now() }) {
  const tags = new Map(
    refs
      .trim()
      .split("\n")
      .map((line) => {
        const [sha, ref] = line.split("\t");
        return [ref?.replace(/^refs\/tags\//, ""), sha];
      }),
  );
  const start = supported.exec(baseline.tag);
  if (!start) throw Error("Pin a stable or Nightly release first.");
  const known = new Map(releases.map((entry) => [entry.tag, entry]));
  const candidates = [];
  for (const [tag, sha] of tags) {
    const match = supported.exec(tag);
    if (!match || compare(match[1], start[1]) < 0) continue;
    if (match[2] && start[2] && compare(tag, baseline.tag) < 0) continue;
    const commit = tags.get(tag + "^{}") ?? sha;
    if (!/^[a-f0-9]{40}$/.test(commit)) throw Error("Invalid upstream commit for " + tag);
    candidates.push({ repo, tag, commit });
  }
  if (!candidates.some((p) => p.tag === baseline.tag && p.commit === baseline.commit))
    throw Error("The pinned upstream release is missing or moved.");
  // Never cycle through releases that aged out of the signed index.
  const recent = candidates.sort((a, b) => compare(b.tag, a.tag)).slice(0, 64);
  const latest = new Set([
    recent.find((p) => !p.tag.includes("-")),
    recent.find((p) => p.tag.includes("-")),
  ]);
  return recent
    .filter((p) => {
      const listed = known.get(p.tag);
      if (listed && p.commit !== listed.commit) throw Error("Upstream tag moved: " + p.tag);
      if (listed && (listed.companion.revision === revision || !latest.has(p))) return false;
      const failure = retry[p.tag];
      return !failure || failure.revision !== revision || failure.after <= now;
    })
    .sort((a, b) => Number(latest.has(b)) - Number(latest.has(a)));
}

export async function cycle({ file, signal, build = localRelease }) {
  const state = existsSync(file) ? readJSON(file) : { retry: {} };
  const save = (patch) => {
    Object.assign(state, patch, { updatedAt: new Date().toISOString() });
    writeFileSync(file + ".tmp", JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    renameSync(file + ".tmp", file);
  };
  try {
    const revision = releaseRevision(root, true);
    const baseline = readJSON(join(root, "integration/upstream.json"));
    const feed = publisherFeed();
    await requireCurrentSupport(feed);
    const saved = await feed.read(currentPath, currentLimit);
    const current = saved ? authenticateCurrent(saved.value) : { revision: 0, releases: [] };
    if (current.revision < (state.observed ?? 0)) throw Error("The release index went backwards.");
    const refs = execFileSync("git", ["ls-remote", "--tags", repo, "refs/tags/v*"], {
      encoding: "utf8",
      timeout: 60000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const queue = plan({
      refs,
      baseline,
      releases: current.releases,
      revision,
      retry: state.retry,
    });
    save({
      revision,
      observed: current.revision,
      pending: queue.map((p) => p.tag),
      error: null,
      active: null,
    });
    // Drain small batches after sleep. A broken tag never blocks the next one.
    for (const target of queue.slice(0, 3)) {
      signal?.throwIfAborted();
      save({ active: target.tag });
      try {
        await build({ publish: true, target, signal });
        delete state.retry[target.tag];
        save({
          active: null,
          pending: state.pending.filter((tag) => tag !== target.tag),
          lastPublished: target.tag,
        });
      } catch (error) {
        signal?.throwIfAborted();
        const attempts = (state.retry[target.tag]?.attempts ?? 0) + 1;
        const after = Date.now() + Math.min(24 * 60, 15 * 2 ** (attempts - 1)) * 60000;
        state.retry[target.tag] = {
          revision,
          attempts,
          after,
          reason: error.message.slice(0, 300),
        };
        console.error(target.tag, error.message);
        save({ active: null, error: "Publication failed for " + target.tag });
      }
    }
    if (state.error) throw Error(state.error);
  } catch (error) {
    save({ active: null, error: error.message.slice(0, 300) });
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const controller = new AbortController();
  for (const name of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.once(name, () => controller.abort(Error("Release stopped.")));
  try {
    await cycle({ file: join(root, "..", "status.json"), signal: controller.signal });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
