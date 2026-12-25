import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const NAMESPACE_PATTERN = /^@[a-z0-9][a-z0-9-]{0,38}$/;
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9.-]{0,63}$/;

export function isSlug(value) {
  return typeof value === "string" && SLUG_PATTERN.test(value);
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

export function isManifestUrl(value) {
  if (!isHttpUrl(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.pathname.toLowerCase().endsWith(".json");
  } catch {
    return false;
  }
}

// Parses @owner/name, owner/name, https://t3extensions.com/owner/name, or .../llms.txt
export function parseNamespaceRef(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const strippedAt = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed;
  if (isSlug(strippedAt)) {
    const [owner, name] = strippedAt.split("/");
    return { namespace: `@${owner}`, owner, name, slug: strippedAt, ref: `@${strippedAt}` };
  }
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
  if (!isSlug(cleanPath)) return null;
  const [owner, name] = cleanPath.split("/");
  return { namespace: `@${owner}`, owner, name, slug: cleanPath, ref: `@${cleanPath}` };
}

export function directorySlug(value) {
  return parseNamespaceRef(value)?.slug ?? null;
}

export function resolveNamespaceTemplate(template, name) {
  return template.replaceAll("{name}", encodeURIComponent(name));
}

export async function fetchJsonSource(sourceUrl) {
  if (sourceUrl.startsWith("file://")) {
    return JSON.parse(NodeFS.readFileSync(NodeURL.fileURLToPath(sourceUrl), "utf8"));
  }
  if (!isHttpUrl(sourceUrl)) {
    const resolved = NodePath.resolve(sourceUrl);
    if (NodeFS.existsSync(resolved)) {
      return JSON.parse(NodeFS.readFileSync(resolved, "utf8"));
    }
    throw new Error(`Invalid JSON source: ${sourceUrl}`);
  }
  const response = await fetch(sourceUrl, {
    headers: { accept: "application/json", "user-agent": "t3extensions-cli/0.6.1" },
    redirect: "follow",
  });
  if (!response.ok) {
    throw new Error(`Request failed with HTTP ${response.status} (${sourceUrl}).`);
  }
  return await response.json();
}

export async function fetchRegistry(registryUrl) {
  const data = await fetchJsonSource(registryUrl);
  if (!data || typeof data !== "object" || !Array.isArray(data.listings)) {
    throw new Error("Registry response is malformed: expected a listings array.");
  }
  return data;
}

export async function fetchRegistriesMap(registriesUrl, localConfig) {
  const merged = {};
  try {
    const remote = await fetchJsonSource(registriesUrl);
    if (remote && typeof remote === "object" && !Array.isArray(remote)) {
      Object.assign(merged, remote);
    }
  } catch {
    // Allow offline or custom-local-namespace operation if remote registries.json is unreachable.
  }
  if (localConfig?.registries && typeof localConfig.registries === "object") {
    Object.assign(merged, localConfig.registries);
  }
  return merged;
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
      item.ref,
      item.title ?? item.name,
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

const T3_APPS = [
  "T3 Code (Nightly).app",
  "T3 Code Nightly.app",
  "T3 Code (Beta).app",
  "T3 Code.app",
];

/** Every T3 Code on this computer, Nightly first. Empty when none can be found. */
export function detectT3Versions(env = process.env, applications = "/Applications") {
  if (env.T3_VERSION?.trim()) return [env.T3_VERSION.trim()];
  const found = [];
  if (process.platform === "darwin") {
    for (const appName of T3_APPS) {
      const plist = `${applications}/${appName}/Contents/Info.plist`;
      if (!NodeFS.existsSync(plist)) continue;
      const result = NodeChildProcess.spawnSync(
        "/usr/libexec/PlistBuddy",
        ["-c", "Print :CFBundleShortVersionString", plist],
        { encoding: "utf8" },
      );
      const version = result.status === 0 ? result.stdout.trim() : "";
      if (version && !found.includes(version)) found.push(version);
    }
  }
  return found;
}

export function detectT3Version(env = process.env) {
  return detectT3Versions(env)[0] ?? null;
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

export function selectBuild(manifest, installedVersion) {
  const builds = manifest?.install?.builds;
  if (installedVersion && builds && typeof builds === "object") {
    const clean = installedVersion.replace(/^v/, "");
    const usable = Object.entries(builds)
      .filter(([, entry]) => entry?.url && entry?.sha256)
      .map(([ver, entry]) => ({ ver, spec: ver.replace(/^v/, ""), entry }));
    // A build that names this version wins. Then the closest "0.1.18-nightly.*".
    const match =
      usable.find(({ spec }) => spec === clean) ??
      usable
        .filter(({ spec }) => spec.endsWith(".*") && clean.startsWith(spec.slice(0, -1)))
        .sort((a, b) => b.spec.length - a.spec.length)[0];
    if (match) {
      return {
        url: match.entry.url,
        sha256: match.entry.sha256,
        matchedVersion: match.ver,
        exact: true,
      };
    }
  }
  return {
    url: manifest?.install?.url ?? null,
    sha256: manifest?.install?.sha256 ?? null,
    matchedVersion: manifest?.t3Versions?.[0] ?? null,
    exact: false,
  };
}
/**
 * The build for the T3 Code versions on this computer. One that has a build of its own decides.
 * With several installed, it is enough when the listing was tested with one of them.
 */
export function selectBuildFor(manifest, versions) {
  for (const installed of versions) {
    const build = selectBuild(manifest, installed);
    if (build.exact) return { ...build, installed, compatible: true };
  }
  const tested = versions.find((version) => isVersionCompatible(manifest?.t3Versions, version));
  return {
    ...selectBuild(manifest, null),
    installed: tested ?? versions[0] ?? null,
    compatible: versions.length === 0 || tested !== undefined,
  };
}
