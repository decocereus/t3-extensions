import type { ToolBinding } from "./toolThreads";
import type { ContributedView, ExtensionSummary, Project, ResolvedView } from "./types";

export type ToolHandoff = {
  /** Bound viewId active when the handoff began, so an external binding change drops stale state. */
  forBindingViewId: string;
  viewId: string;
};

export type ReturnTarget = {
  viewId: string;
  title: string;
};

export type ToolThreadResolution =
  | {
      status: "library-mismatch";
      viewId: string;
      boundLibraryId: string;
      currentLibraryId: string;
      returnTarget: ReturnTarget | null;
    }
  | {
      status: "project-missing";
      viewId: string;
      projectId: string;
      returnTarget: ReturnTarget | null;
    }
  | {
      status: "extension-disabled";
      viewId: string;
      project: Project;
      extension: ExtensionSummary;
      view: ContributedView;
      returnTarget: ReturnTarget | null;
    }
  | {
      status: "extension-missing";
      viewId: string;
      project: Project;
      returnTarget: ReturnTarget | null;
    }
  | {
      status: "ready";
      viewId: string;
      project: Project;
      active: ResolvedView;
      returnTarget: ReturnTarget | null;
    };

function orderedViews(extensions: readonly ExtensionSummary[]): ResolvedView[] {
  return extensions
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

function matchView(views: readonly ResolvedView[], requested: string): ResolvedView | undefined {
  return (
    views.find(({ view }) => view.id === requested) ??
    views.find(
      ({ extension }) => extension.id === requested || extension.aliases.includes(requested),
    )
  );
}

function findViews(
  extensions: readonly ExtensionSummary[],
  requested: string,
  filter?: (extension: ExtensionSummary) => boolean,
): ResolvedView | undefined {
  const pool = filter ? extensions.filter(filter) : extensions;
  return matchView(orderedViews(pool), requested);
}

/** Resolves a tool thread's active library, project and view without falling back to unrelated defaults. */
export function resolveToolThreadState({
  libraryId,
  projects,
  extensions,
  binding,
  handoff,
}: {
  libraryId: string;
  projects: readonly Project[];
  extensions: readonly ExtensionSummary[];
  binding: ToolBinding;
  handoff: ToolHandoff | null;
}): ToolThreadResolution {
  const boundView = findViews(extensions, binding.viewId);
  const handedOff =
    handoff !== null &&
    handoff.forBindingViewId === binding.viewId &&
    handoff.viewId !== binding.viewId &&
    handoff.viewId !== boundView?.view.id;
  const viewId = handedOff ? handoff.viewId : binding.viewId;
  const returnTarget: ReturnTarget | null = handedOff
    ? { viewId: boundView?.view.id ?? binding.viewId, title: boundView?.view.title ?? binding.viewId }
    : null;

  if (libraryId !== binding.libraryId) {
    return {
      status: "library-mismatch",
      viewId,
      boundLibraryId: binding.libraryId,
      currentLibraryId: libraryId,
      returnTarget,
    };
  }

  const project = projects.find((item) => item.id === binding.projectId);
  if (!project) {
    return {
      status: "project-missing",
      viewId,
      projectId: binding.projectId,
      returnTarget,
    };
  }

  const active = findViews(extensions, viewId, (item) => item.enabled);
  if (active) {
    return {
      status: "ready",
      viewId: active.view.id,
      project,
      active,
      returnTarget,
    };
  }

  const disabled = findViews(extensions, viewId, (item) => !item.enabled);
  if (disabled) {
    return {
      status: "extension-disabled",
      viewId: disabled.view.id,
      project,
      extension: disabled.extension,
      view: disabled.view,
      returnTarget,
    };
  }

  return {
    status: "extension-missing",
    viewId,
    project,
    returnTarget,
  };
}

/** Opens an enabled view in the same project while remembering the thread's original bound tool. */
export function resolveHandoffTarget(
  binding: ToolBinding,
  extensions: readonly ExtensionSummary[],
  requested: string,
): { accepted: true; handoff: ToolHandoff | null } | { accepted: false } {
  const found = findViews(extensions, requested, (item) => item.enabled);
  if (!found) return { accepted: false };
  const bound = findViews(extensions, binding.viewId);
  if (found.view.id === binding.viewId || found.view.id === bound?.view.id) {
    return { accepted: true, handoff: null };
  }
  return {
    accepted: true,
    handoff: { forBindingViewId: binding.viewId, viewId: found.view.id },
  };
}

/** Updates only the thread's library and project binding while keeping its bound tool view. */
export function rebindProject(
  binding: ToolBinding,
  libraryId: string,
  projectId: string,
): ToolBinding {
  return { libraryId, projectId, viewId: binding.viewId };
}

/** Inserts or updates a project in the local list so newly created projects resolve immediately. */
export function upsertProject(projects: readonly Project[], next: Project): Project[] {
  const index = projects.findIndex((item) => item.id === next.id);
  if (index < 0) return [...projects, next];
  return projects.map((item, position) => (position === index ? next : item));
}

/** Excludes chat layout, title, workspace and binding so toggling chat never remounts the host. */
export const toolHostKey = (url: string, thread: string, attempt: number) =>
  ["tool", url, thread, attempt].join();

/** Excludes chat layout and title so toggling chat never remounts the editor iframe or clears undo. */
export const toolFrameKey = (projectId: string, viewId: string) => `${projectId}:${viewId}`;
