import { assess } from "../scripts/companion.mjs";
import { readCurrent } from "../scripts/current.mjs";
import { configuredFeed } from "../scripts/prebuilt.mjs";
import { listCatalog } from "./catalog.mjs";
import { compareVersions, supportsHost } from "./registry.mjs";

const HOUR = 3_600_000;

/** Catalog versions newer than the one in use and the one waiting for review. */
export function extensionUpdates(extensions, catalog) {
  return extensions.flatMap(({ id, version, candidate }) => {
    const newest = catalog
      .filter((entry) => entry.id === id && supportsHost(entry.engines.t3Host))
      .filter((entry) => compareVersions(entry.version, version) > 0)
      .filter((entry) => !candidate || compareVersions(entry.version, candidate.version) > 0)
      .sort((a, b) => compareVersions(b.version, a.version))[0];
    return newest ? [{ id, name: newest.name, version: newest.version }] : [];
  });
}

// Looks for signed releases when the companion starts and every few hours. It only reads metadata.
// The user starts every download and restart.
export function createDiscovery({
  extensions,
  config = configuredFeed,
  current = readCurrent,
  catalog = () => listCatalog(),
  compare = assess,
  interval = 6 * HOUR,
  retry = HOUR / 4,
  tick = 60_000,
  now = Date.now,
} = {}) {
  let record = null;
  let entries = [];
  let checkedAt = null;
  let error = "";
  let next = 0;
  let running = null;
  let timer;

  async function run() {
    const feed = config();
    const problems = [];
    const attempt = async (read, save) => {
      try {
        save(await read());
      } catch (cause) {
        problems.push(cause.message);
      }
    };
    if (feed)
      await Promise.all([
        attempt(
          () => current(feed),
          (value) => (record = value),
        ),
        attempt(catalog, (value) => (entries = value)),
      ]);
    error = problems.join(" ").slice(0, 300);
    checkedAt = now();
    next = checkedAt + (error ? retry : interval);
  }
  const check = () => (running ??= run().finally(() => (running = null)));
  return {
    check,
    start() {
      void check().catch(() => {});
      // A short tick notices that the Mac slept through the interval.
      timer = setInterval(() => {
        if (now() >= next) void check().catch(() => {});
      }, tick);
      timer.unref();
    },
    stop: () => clearInterval(timer),
    // Compared on every read, so an update that was just installed is no longer offered.
    snapshot() {
      const releases = {};
      for (const entry of record?.releases ?? []) {
        const found = compare(entry);
        if (found) releases[entry.tag.slice(1)] = found;
      }
      return {
        checking: running !== null,
        checkedAt,
        error,
        releases,
        extensions: extensionUpdates(extensions(), entries),
      };
    },
  };
}
