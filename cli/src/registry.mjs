import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9.-]{0,63}$/;

export function isSlug(value) {
  return typeof value === "string" && SLUG_PATTERN.test(value);
}

export function directorySlug(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (isSlug(trimmed)) return trimmed;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "t3extensions.com" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return null;
  }
  const cleanPath = parsed.pathname.replace(/^\/+|\/+$/g, "").replace(/\/llms\.txt$/, "");
  return isSlug(cleanPath) ? cleanPath : null;
}

export function isHttpUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

export async function fetchRegistry(registryUrl) {
  if (registryUrl.startsWith("file://")) {
    const filePath = NodeURL.fileURLToPath(registryUrl);
    return validateRegistry(JSON.parse(NodeFS.readFileSync(filePath, "utf8")));
  }
  if (!isHttpUrl(registryUrl)) {
    const resolved = NodePath.resolve(registryUrl);
    if (NodeFS.existsSync(resolved)) {
      return validateRegistry(JSON.parse(NodeFS.readFileSync(resolved, "utf8")));
    }
    throw new Error(`Invalid registry source: ${registryUrl}`);
  }
  const response = await fetch(registryUrl, {
    headers: { accept: "application/json", "user-agent": "t3extensions-cli/0.5.0" },
  });
  if (!response.ok) {
    throw new Error(`Registry request failed with HTTP ${response.status} (${registryUrl}).`);
  }
  return validateRegistry(await response.json());
}

function validateRegistry(data) {
  if (!data || typeof data !== "object" || !Array.isArray(data.listings)) {
    throw new Error("Registry response is malformed: expected a listings array.");
  }
  return data;
}

export function findListing(registry, slug) {
  return registry.listings.find((item) => item.slug === slug) ?? null;
}

export function filterListings(registry, { query } = {}) {
  const needle = typeof query === "string" ? query.trim().toLowerCase() : "";
  return registry.listings.filter((item) => {
    if (!needle) return true;
    const haystack = [
      item.slug,
      item.name,
      item.tagline,
      item.description,
      item.author?.name,
      item.author?.handle,
      item.author?.twitter,
      ...(item.tags ?? []),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(needle);
  });
}

export function detectT3Version(env = process.env) {
  if (env.T3_VERSION) return env.T3_VERSION.trim();
  if (process.platform === "darwin") {
    for (const appName of ["T3 Code Nightly.app", "T3 Code.app"]) {
      const plist = `/Applications/${appName}/Contents/Info.plist`;
      if (!NodeFS.existsSync(plist)) continue;
      const result = NodeChildProcess.spawnSync(
        "/usr/libexec/PlistBuddy",
        ["-c", "Print :CFBundleShortVersionString", plist],
        { encoding: "utf8" },
      );
      if (result.status === 0 && result.stdout.trim()) return result.stdout.trim();
    }
  }
  return null;
}

export function isVersionCompatible(t3Versions, installedVersion) {
  if (!installedVersion || !Array.isArray(t3Versions) || t3Versions.length === 0) return true;
  if (t3Versions.includes("*")) return true;
  const clean = installedVersion.replace(/^v/, "");
  return t3Versions.some((spec) => {
    const normalized = spec.replace(/^v/, "");
    if (normalized === clean) return true;
    if (normalized.endsWith(".*")) {
      return clean.startsWith(normalized.slice(0, -1));
    }
    if (normalized.startsWith("^")) {
      const base = normalized.slice(1).split(".").slice(0, 2).join(".");
      return clean.startsWith(base + ".") || clean === normalized.slice(1);
    }
    return false;
  });
}

export function selectBuild(listing, installedVersion) {
  const builds = listing?.install?.builds;
  if (installedVersion && builds && typeof builds === "object") {
    const clean = installedVersion.replace(/^v/, "");
    for (const [ver, entry] of Object.entries(builds)) {
      if (ver.replace(/^v/, "") === clean && entry?.url && entry?.sha256) {
        return {
          url: entry.url,
          sha256: entry.sha256,
          matchedVersion: ver,
          exact: true,
        };
      }
    }
  }
  return {
    url: listing?.install?.url ?? null,
    sha256: listing?.install?.sha256 ?? null,
    matchedVersion: listing?.t3Versions?.[0] ?? null,
    exact: false,
  };
}
