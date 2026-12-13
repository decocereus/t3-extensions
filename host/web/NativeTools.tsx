import { lazy, Suspense, useEffect, useSyncExternalStore } from "react";
import { useMatches, useNavigate, useSearch } from "@tanstack/react-router";
import {
  parseScopedProjectKey,
  parseScopedThreadKey,
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type ModelSelection,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import { useGT } from "gt-react";
import { Blocks, LayoutGrid } from "lucide-react";
import { useComposerDraftStore } from "~/composerDraftStore";
import { sortScopedProjectsForSidebar } from "~/components/Sidebar.logic";
import { isToolsPage, useCloseAppModal } from "~/components/sidebar/mainAppLocation";
import {
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarMobile,
} from "~/components/ui/sidebar";
import { toastManager } from "~/components/ui/toast";
import { isElectron } from "~/env";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useShownThreadRouteTarget } from "~/hooks/useShownThreadRouteTarget";
import { isEditableFocused } from "~/lib/editableFocus";
import { newThreadId } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import {
  resolveDefaultProviderModelSelection,
  resolveProjectDefaultProviderModelSelection,
} from "~/providerInstances";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { registerCommands } from "~/shortcuts/dispatcher";
import {
  readProject,
  readThreadShell,
  useProjects,
  useQuietThreadShell,
  useThreadShells,
  useVisibleThreadShells,
  waitForThreadShell,
} from "~/state/entities";
import { useConnectedEnvironmentIds, useEnvironments } from "~/state/environments";
import { environmentServerConfigsAtom } from "~/state/server";
import { useEnvironmentsWithScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { ToolGlyph } from "./ToolArt";
import { connectToolRelay, threadHash } from "./toolRelay";
import { createToolSync } from "./toolSync";
import {
  createBoundThread,
  createToolThreads,
  readBinding,
  recentTools,
  type ToolBinding,
} from "./toolThreads";

// The sidebar loads this module with the app, so the page itself stays a separate chunk.
const ToolsHome = lazy(() => import("./ToolsHome"));

type Page = "tools" | "extensions";

export const toolThreads = createToolThreads(() => localStorage);
if (typeof window !== "undefined")
  window.addEventListener("storage", (event) => toolThreads.refresh(event.key));

/**
 * Opens a tool beside the chat of an existing thread, and from then on whenever the thread opens.
 * Throws when the key or the binding is not valid.
 */
export function attachToolThread(threadKey: string, binding: ToolBinding): void {
  toolThreads.bind(threadKey, binding, "split");
}

/** Makes a thread ordinary again on every device. Its chat and the tool's project stay. */
export function detachToolThread(threadKey: string): void {
  toolThreads.remove(threadKey);
}

const toolSync = createToolSync({
  store: toolThreads,
  connect: connectToolRelay,
  hash: threadHash,
  readBinding,
  exclusive: (name, task) => navigator.locks.request(name, task),
  visible: () => document.visibilityState === "visible",
});

let syncMounts = 0;

/** Shares tool bindings with the machines this window is already connected to. */
function ToolThreadSync() {
  const connected = useConnectedEnvironmentIds();
  const shells = useThreadShells();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the companions' sync which machines are connected and which threads they list
  useEffect(() => {
    const threads = new Map(
      connected.map((id) => [id, [] as { key: string; updatedAt: string }[]]),
    );
    for (const shell of shells)
      if (shell.archivedAt == null && shell.deletedAt == null)
        threads.get(shell.environmentId)?.push({
          key: scopedThreadKey(scopeThreadRef(shell.environmentId, shell.id)),
          updatedAt: shell.updatedAt,
        });
    toolSync.watch([...threads].map(([environmentId, list]) => ({ environmentId, threads: list })));
  }, [connected, shells]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows window focus, and closes the companion connections with the last sidebar
  useEffect(() => {
    syncMounts++;
    const wake = () => {
      if (document.visibilityState === "visible") toolSync.wake();
    };
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    return () => {
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
      // The sidebar can render twice, as on narrow windows. Only the last one stops the sync.
      if (--syncMounts === 0) toolSync.watch([]);
    };
  }, []);
  return null;
}

/** The saved tool of a thread, or undefined for an ordinary thread. */
export function useToolThread(threadKey: string | null) {
  return useSyncExternalStore(toolThreads.subscribe, () => toolThreads.get(threadKey));
}

export function useOpenTools() {
  const navigate = useNavigate();
  return (page: Page, replace = false) =>
    void navigate({
      to: "/tools",
      search: page === "extensions" ? { page } : {},
      replace,
    });
}

/** Marks a thread row that opens a tool with that tool's glyph. */
export function ToolThreadGlyph({ threadKey }: { threadKey: string }) {
  const gt = useGT();
  const viewId = useSyncExternalStore(
    toolThreads.subscribe,
    () => toolThreads.get(threadKey)?.binding.viewId,
  );
  return viewId === undefined ? null : (
    <span
      role="img"
      aria-label={gt`Tool thread`}
      className="inline-flex shrink-0 text-muted-foreground/65"
    >
      <ToolGlyph viewId={viewId} size={13} />
    </span>
  );
}

export function ToolsNavigation() {
  const gt = useGT();
  const openTools = useOpenTools();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const current = useMatches({
    select: (matches): Page | null => {
      const match = matches.find(({ pathname }) => isToolsPage(pathname));
      if (!match) return null;
      return "page" in match.search && match.search.page === "extensions" ? "extensions" : "tools";
    },
  });
  if (!isElectron) return null;
  function open(page: Page) {
    if (isMobile) setOpenMobile(false);
    // Switching pages keeps one history entry, so Back still leaves for the thread.
    if (page !== current) openTools(page, current !== null);
  }
  return (
    <SidebarMenu className="mb-1 flex-row">
      <ToolThreadSync />
      <SidebarMenuItem className="min-w-0 flex-1">
        <SidebarMenuButton
          size="sm"
          isActive={current === "tools"}
          aria-current={current === "tools" ? "page" : undefined}
          onClick={() => open("tools")}
        >
          <LayoutGrid />
          <span>{gt`Tools`}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
      <SidebarMenuItem className="min-w-0 flex-1">
        <SidebarMenuButton
          size="sm"
          isActive={current === "extensions"}
          aria-current={current === "extensions" ? "page" : undefined}
          onClick={() => open("extensions")}
        >
          <Blocks />
          <span>{gt`Extensions`}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

/**
 * The model and permissions a new draft in this project would start with. The thread route
 * resolves an unstarted thread's model again, so a provider that goes away later is not sent.
 */
function newThreadDefaults(ref: ScopedProjectRef) {
  const project = readProject(ref);
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(ref.environmentId);
  if (!project || project.archivedAt != null || !config) return null;
  const { providers, settings } = config;
  const { defaultModelSelection, defaultRuntimeMode } = resolveProjectSettings(
    settings,
    project.id,
    project,
  ).settings;
  const drafts = useComposerDraftStore.getState();
  const lastUsed = drafts.stickyActiveProvider
    ? drafts.stickyModelSelectionByProvider[drafts.stickyActiveProvider]
    : undefined;
  // Another environment may not have the provider that was used last.
  const usable: ModelSelection | null =
    lastUsed && resolveDefaultProviderModelSelection(providers, lastUsed) === lastUsed
      ? lastUsed
      : null;
  const { selection } = resolveNewThreadModelSelection({
    defaultSelection:
      defaultModelSelection ??
      usable ??
      resolveProjectDefaultProviderModelSelection(providers, settings, project.id),
    fallbackSelection: settings.fallbackModelSelection ?? null,
    providers,
    settings,
    projectId: project.id,
    now: Date.now(),
  });
  return { modelSelection: selection, runtimeMode: defaultRuntimeMode };
}

function useToolProjects() {
  const { environments } = useEnvironments();
  const connected = useConnectedEnvironmentIds();
  const operable = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const threads = useVisibleThreadShells();
  const projects = sortScopedProjectsForSidebar(
    useProjects().filter(
      (project) =>
        project.archivedAt == null &&
        connected.includes(project.environmentId) &&
        operable.has(project.environmentId),
    ),
    threads,
    "updated_at",
  );
  const labels = new Map(environments.map((item) => [item.environmentId, item.label]));
  const severalEnvironments = new Set(projects.map((item) => item.environmentId)).size > 1;

  const { shownTarget } = useShownThreadRouteTarget();
  const { defaultProjectRef } = useHandleNewThread();
  const shownShell = useQuietThreadShell(
    shownTarget?.kind === "server" ? shownTarget.threadRef : null,
  );
  const shownDraft = useComposerDraftStore((store) =>
    shownTarget?.kind === "draft" ? store.getDraftSession(shownTarget.draftId) : null,
  );
  const shown = shownShell ?? shownDraft;

  const listed = projects.map((project) => {
    const label = severalEnvironments ? labels.get(project.environmentId) : undefined;
    return {
      key: scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
      name: label ? `${project.title} (${label})` : project.title,
    };
  });
  const preferred = [
    shown && scopedProjectKey(scopeProjectRef(shown.environmentId, shown.projectId)),
    defaultProjectRef && scopedProjectKey(defaultProjectRef),
  ];
  const found =
    preferred.find((key) => listed.some((project) => project.key === key)) ?? listed[0]?.key;
  const recent = threads
    .filter((thread) => thread.archivedAt == null && thread.deletedAt == null)
    .map((thread) => ({
      key: scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
      title: thread.title,
    }));
  return { projects: listed, defaultProjectKey: found ?? "", shells: recent };
}

/** Closes the page on Escape, unless a field, a dialog or a menu is using the key. */
function useEscape(close: () => void) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the page's Escape key with T3's shortcut dispatcher
  useEffect(
    () =>
      registerCommands(
        {},
        {
          observe: (event, consumed) => {
            if (consumed || event.repeat || event.isComposing || event.key !== "Escape") return;
            if (isEditableFocused(event.target)) return;
            if (document.querySelector('dialog[open], [data-slot$="-popup"][data-open]')) return;
            event.preventDefault();
            close();
          },
        },
      ),
    [close],
  );
}

/** Home and the extension manager, shown in the main area over the thread they were opened from. */
export function ToolsPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const { page = "tools" } = useSearch({ from: "/_chat/tools" });
  const openTools = useOpenTools();
  const close = useCloseAppModal();
  const { projects, defaultProjectKey, shells } = useToolProjects();
  const threads = useSyncExternalStore(toolThreads.subscribe, toolThreads.all);
  const createThread = useOrchestrationCommand(threadEnvironment.create, { reportFailure: false });
  useEscape(() => void close());

  async function create({
    projectKey,
    title,
    ...binding
  }: ToolBinding & { projectKey: string; title: string }) {
    const projectRef = parseScopedProjectKey(projectKey);
    const defaults = projectRef && newThreadDefaults(projectRef);
    if (!projectRef || !defaults) throw new Error(gt`This project is not available. Pick another.`);
    const { modelSelection, runtimeMode } = defaults;
    if (!modelSelection) throw new Error(gt`Set up a provider for this project first.`);
    const threadRef = scopeThreadRef(projectRef.environmentId, newThreadId());
    await createBoundThread({
      bind: () => toolThreads.bind(scopedThreadKey(threadRef), binding),
      dispatch: async () => {
        const result = await createThread({
          environmentId: threadRef.environmentId,
          input: {
            threadId: threadRef.threadId,
            projectId: projectRef.projectId,
            title: title.trim() || gt`New tool thread`,
            modelSelection,
            runtimeMode,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: null,
            worktreePath: null,
          },
        });
        if (result._tag === "Failure") {
          const error = squashAtomCommandFailure(result);
          throw error instanceof Error ? error : new Error(gt`The thread could not be created.`);
        }
      },
      waitForShell: () => waitForThreadShell(threadRef),
    });
    await navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  }

  function resume(key: string) {
    const threadRef = parseScopedThreadKey(key);
    if (!threadRef || !readThreadShell(threadRef)) {
      toastManager.add({ type: "error", title: gt`This thread is no longer available` });
      return;
    }
    toolThreads.setLayout(key, toolThreads.get(key)?.layout === "split" ? "split" : "tool");
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  }

  return (
    <SidebarInset
      {...workspaceAreaProps("tools", 1, page === "tools" ? gt`Tools` : gt`Extensions`)}
      role="main"
      className="absolute inset-0 min-h-0 overflow-hidden overscroll-y-none"
    >
      <Suspense fallback={null}>
        <ToolsHome
          page={page}
          onPage={(next) => openTools(next, true)}
          onBack={() => void close()}
          projects={projects}
          defaultProjectKey={defaultProjectKey}
          recent={recentTools(threads, shells)}
          onCreate={create}
          onResume={resume}
        />
      </Suspense>
    </SidebarInset>
  );
}
