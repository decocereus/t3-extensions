import type { ExtensionSummary, Library, Project, ResolvedView } from "./types";

export type RecentThread = {
  key: string;
  title: string;
  viewId: string;
  projectId: string;
  libraryId: string;
  updatedAt: string;
};

export type NewThread = {
  projectKey: string;
  title: string;
  libraryId: string;
  projectId: string;
  viewId: string;
};

/** `base` and `library` stay after a lost connection, so open dialogs keep what the user typed. */
export type Companion = {
  status: "connecting" | "ready" | "offline" | "outdated" | "failed";
  base?: string | undefined;
  library?: Library | undefined;
  error?: string;
};

type Connection = {
  connect: () => Promise<{ url?: unknown }>;
  capabilities: (base: string) => Promise<{ protocol: number }>;
  library: (base: string) => Promise<Library>;
};

/** Reads the companion once. Every failure becomes a status, so polling never rejects. */
export async function readCompanion(io: Connection, protocol: number): Promise<Companion> {
  let base: string | undefined;
  try {
    const { url } = await io.connect();
    if (typeof url !== "string" || !/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/$/.test(url))
      return { status: "offline" };
    base = url;
    if ((await io.capabilities(base)).protocol !== protocol) return { status: "outdated", base };
    return { status: "ready", base, library: await io.library(base) };
  } catch (cause) {
    const status = cause instanceof Error && "status" in cause ? cause.status : undefined;
    // Only an answer from the companion has a status. Anything else means it is not running.
    if (status === undefined || !base) return { status: "offline" };
    // Companions without this protocol have no capabilities route.
    if (status === 404 || status === 426) return { status: "outdated", base };
    return { status: "failed", base, error: (cause as Error).message };
  }
}

/** Applies a poll. Returns `current` when nothing changed, so idle polls do not render. */
export function settle(current: Companion, next: Companion): Companion {
  const sameBase = current.base === next.base;
  const late =
    sameBase && current.library && next.library && next.library.revision < current.library.revision;
  if (late) return current;
  const merged: Companion =
    next.status === "offline" || next.status === "failed"
      ? { ...next, base: next.base ?? current.base, library: current.library }
      : next;
  return JSON.stringify(merged) === JSON.stringify(current) ? current : merged;
}

/** The first of these ids that the library still has, else the library's first project. */
export function pickProject(
  projects: Project[],
  ids: (string | null | undefined)[],
): Project | undefined {
  const found = ids.map((id) => projects.find((item) => item.id === id)).find(Boolean);
  return found ?? projects[0];
}

export const suggestTitle = (tool: string, project: string) => `${tool}: ${project}`;

/** Newest first, with names only where this companion knows them. */
export function describeRecent(recent: RecentThread[], library: Library | undefined) {
  const views = (library?.extensions ?? []).flatMap((item: ExtensionSummary) =>
    (item.contributes.views ?? []).map((view) => ({ id: view.id, title: view.title })),
  );
  return recent
    .map((item) => ({
      ...item,
      tool: views.find((view) => view.id === item.viewId)?.title ?? "",
      project:
        (item.libraryId === library?.libraryId &&
          library.projects.find((project) => project.id === item.projectId)?.name) ||
        "",
    }))
    .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
}

/** What a new thread was opened for. It never follows the page to another library or project. */
export type Target = { libraryId: string; tool: ResolvedView; project: Project };

export type Blocker = "unavailable" | "library-changed" | "tool-off" | "project-missing";

/** Why this thread cannot start now. `projectId` is absent when the thread gets a new project. */
export function findBlocker(
  { status, library }: Companion,
  { libraryId, viewId, projectId }: { libraryId: string; viewId: string; projectId?: string },
): Blocker | undefined {
  // After a lost connection `library` is only the last good snapshot.
  if (status !== "ready" || !library) return "unavailable";
  if (library.libraryId !== libraryId) return "library-changed";
  const hasView = ({ enabled, contributes }: ExtensionSummary) =>
    enabled && contributes.views?.some((view) => view.id === viewId);
  if (!library.extensions.some(hasView)) return "tool-off";
  if (projectId !== undefined && !library.projects.some((item) => item.id === projectId))
    return "project-missing";
}

/**
 * Starts a thread after a fresh look at the companion, and returns the blocker if that fails.
 * A retry reuses the media project that a failed attempt already created.
 */
export async function startThread(
  draft: {
    target: Target;
    projectKey: string;
    title: string;
    /** Names a new media project. Absent to use the target's own. */
    newProject?: { name: string; created: Project | undefined } | undefined;
  },
  io: {
    read: () => Promise<Companion>;
    createProject: (base: string, name: string) => Promise<Project>;
    onProject: (project: Project) => void;
    onCreate: (input: NewThread) => Promise<void>;
  },
): Promise<Blocker | undefined> {
  const { target, newProject } = draft;
  const { libraryId, tool } = target;
  const companion = await io.read();
  const blocker = findBlocker(companion, {
    libraryId,
    viewId: tool.view.id,
    ...(!newProject && { projectId: target.project.id }),
  });
  if (blocker) return blocker;
  const { base, library } = companion;
  if (!base || !library) return "unavailable";

  let { project } = target;
  if (newProject) {
    const name = newProject.name.trim();
    const { created } = newProject;
    const reusable =
      created?.name === name && library.projects.some((item) => item.id === created.id);
    project = reusable ? created : await io.createProject(base, name);
    if (!reusable) io.onProject(project);
  }
  await io.onCreate({
    projectKey: draft.projectKey,
    title: draft.title.trim(),
    libraryId,
    projectId: project.id,
    viewId: tool.view.id,
  });
}
