import type {
  CatalogEntry,
  ExtensionSummary,
  ExtensionsResponse,
  Release,
  ResolvedCommand,
  ResolvedView,
  UpdateStatus,
} from "./types";

const enabledOnly = (extensions: ExtensionSummary[]) => extensions.filter((item) => item.enabled);

export function collectViews(extensions: ExtensionSummary[]): ResolvedView[] {
  return enabledOnly(extensions)
    .flatMap((extension) =>
      (extension.contributes.views ?? []).map((view) => ({ extension, view })),
    )
    .sort(
      (a, b) =>
        (a.view.order ?? 100) - (b.view.order ?? 100) ||
        a.view.title.localeCompare(b.view.title) ||
        a.view.id.localeCompare(b.view.id),
    );
}

export function collectCommands(extensions: ExtensionSummary[]): ResolvedCommand[] {
  return enabledOnly(extensions)
    .flatMap((extension) =>
      (extension.contributes.commands ?? []).map((command) => ({ extension, command })),
    )
    .sort(
      (a, b) =>
        a.extension.name.localeCompare(b.extension.name) ||
        a.command.title.localeCompare(b.command.title) ||
        a.command.id.localeCompare(b.command.id),
    );
}

/** Accepts a view ID, or the ID or alias of an extension to open its first view. */
export function resolveView(views: ResolvedView[], requested: string): ResolvedView | undefined {
  return (
    views.find(({ view }) => view.id === requested) ??
    views.find(
      ({ extension }) => extension.id === requested || extension.aliases.includes(requested),
    )
  );
}

/** Keeps the current snapshot when nothing changed or when an older poll answers late. */
export function advance(current: ExtensionsResponse, next: ExtensionsResponse): ExtensionsResponse {
  if (next.revision < current.revision) return current;
  return JSON.stringify(next) === JSON.stringify(current) ? current : next;
}

/** Browser features for a view's frame. Only approved Studio gets any, for its video player. */
export const frameFeatures = ({ id, enabled, nativeApproved }: ExtensionSummary) =>
  id === "studio" && enabled && nativeApproved ? "fullscreen; autoplay" : undefined;

/** Changes whenever the host may have ended an extension's sessions. */
export const sessionStamp = (revision: number, { status, digest }: ExtensionSummary) =>
  [revision, status, digest].join(":");

function compareIdentifiers(a: string, b: string): number {
  const numeric = [a, b].map((item) => /^\d+$/.test(item));
  if (numeric[0] && numeric[1]) return Number(a) - Number(b);
  if (numeric[0] !== numeric[1]) return numeric[0] ? -1 : 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

function compareSemver(a: string, b: string): number {
  const parse = (version: string) => {
    const [core = "", ...rest] = version.replace(/\+.*/, "").split("-");
    return { core: core.split("."), prerelease: rest.length ? rest.join("-").split(".") : [] };
  };
  const [left, right] = [parse(a), parse(b)];
  for (const [index, part] of left.core.entries()) {
    const order = Number(part) - Number(right.core[index]);
    if (order) return order;
  }
  // A release ranks above its prereleases.
  if (!left.prerelease.length || !right.prerelease.length)
    return right.prerelease.length - left.prerelease.length;
  for (const [index, part] of left.prerelease.entries()) {
    const other = right.prerelease[index];
    const order = other === undefined ? 1 : compareIdentifiers(part, other);
    if (order) return order;
  }
  return left.prerelease.length - right.prerelease.length;
}

export const isNewer = (a: string, b: string) => compareSemver(a, b) > 0;

/** The newest catalog version above both the one in use and the one waiting for review. */
export function findCatalogUpdate(
  extension: ExtensionSummary,
  catalog: CatalogEntry[],
): CatalogEntry | undefined {
  const { id, version, candidate } = extension;
  return catalog
    .filter(
      (entry) =>
        entry.id === id &&
        entry.supported !== false &&
        isNewer(entry.version, version) &&
        (!candidate || isNewer(entry.version, candidate.version)),
    )
    .sort((a, b) => compareSemver(b.version, a.version))[0];
}

export type UpdateStep =
  | "none"
  | "building"
  | "installing"
  | "reload"
  | "install"
  | "prepare"
  | "manual";

/**
 * The next step for Tools on this desktop version. `mismatch` means the open frontend was built
 * for another T3 version, so there is always something to repair.
 */
export function updateStep(
  status: UpdateStatus | undefined,
  version: string | undefined,
  mismatch: boolean,
): UpdateStep {
  if (!version) return "none";
  if (status?.phase === "building") return "building";
  if (status?.phase === "applying") return "installing";
  if (status?.ready === "v" + version) return "install";
  if (mismatch && status?.pin === "v" + version) return "reload";
  const release = status?.updates?.releases[version];
  if (release?.kind === "manual") return "manual";
  return release || mismatch ? "prepare" : "none";
}

/** Finds the version the user chose to review, or nothing once that digest is gone or in use. */
export function findReview(
  extensions: ExtensionSummary[],
  { id, digest }: { id: string; digest: string },
): { extension: ExtensionSummary; release: Release; current?: ExtensionSummary } | undefined {
  const extension = extensions.find((item) => item.id === id);
  if (!extension) return;
  if (extension.candidate?.digest === digest)
    return { extension, release: extension.candidate, current: extension };
  if (extension.digest === digest && !extension.enabled) return { extension, release: extension };
}

/** Capabilities a version has that the version in use does not. */
export function addedCapabilities(release: Release, current?: Release) {
  return {
    permissions: release.permissions.filter((item) => !current?.permissions.includes(item)),
    native: release.trust === "native" && current?.trust !== "native",
    mcp: !!release.contributes.mcp && !current?.contributes.mcp,
  };
}

export const inferInstallSource = (path: string): "package" | "directory" =>
  path.trim().toLowerCase().endsWith(".t3ext") ? "package" : "directory";

export function matchesSearch(query: string, fields: string[]): boolean {
  const text = fields.join(" ").toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word));
}
