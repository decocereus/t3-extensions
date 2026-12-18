import { useEffect, useEffectEvent, useState } from "react";
import { flushSync } from "react-dom";
import { useGT } from "gt-react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  Blocks,
  ChevronDown,
  FolderOpen,
  LoaderCircle,
  Search,
  Terminal,
  Unplug,
} from "lucide-react";
import { PageEmptyState } from "~/components/PageEmptyState";
import { RelativeTime } from "~/components/RelativeTime";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { Button } from "~/components/ui/button";
import { Kbd } from "~/components/ui/kbd";
import { isElectron } from "~/env";
import { cn, isMacPlatform } from "~/lib/utils";
import { fetchCapabilities, fetchLibrary } from "./api";
import { CommandPicker } from "./CommandPicker";
import { ExtensionManager } from "./ExtensionManager";
import {
  describeRecent,
  pickProject,
  readCompanion,
  settle,
  type Companion,
  type NewThread,
  type RecentThread,
  type Target,
} from "./home";
import { NewThreadDialog } from "./NewThreadDialog";
import { ProjectPicker } from "./ProjectPicker";
import { hostProtocol } from "./registry.generated";
import { collectCommands, collectViews, resolveView } from "./state";
import { ToolArt, ToolGlyph, toolKind } from "./ToolArt";
import type { Library, Project, ResolvedView } from "./types";
import { Upstream } from "./Upstream";
import host from "./host.module.css";
import styles from "./home.module.css";

const POLL_MS = 2000;
// Home's own choice. Thread bindings use other keys, and this page never writes them.
const savedProjectKey = (libraryId: string) => "studio:home:" + libraryId;

const read = () =>
  readCompanion(
    {
      connect: () =>
        fetch("./studio-connect.json", { cache: "no-store" }).then((response) => response.json()),
      capabilities: fetchCapabilities,
      library: fetchLibrary,
    },
    hostProtocol,
  );

type Page = "tools" | "extensions";
type OverlayRequest = { kind: "commands" | "projects" } | { kind: "thread"; target: Target };
type Overlay = OverlayRequest & { opener: Element | null };

interface Props {
  page: Page;
  onPage: (page: Page) => void;
  onBack: () => void;
  projects: { key: string; name: string }[];
  defaultProjectKey: string;
  recent: RecentThread[];
  onCreate: (input: NewThread) => Promise<void>;
  onResume: (key: string) => void;
}

export default function ToolsHome({
  page,
  onPage,
  onBack,
  projects,
  defaultProjectKey,
  recent,
  onCreate,
  onResume,
}: Props) {
  const gt = useGT();
  const [companion, setCompanion] = useState<Companion>({ status: "connecting" });
  const [chosen, setChosen] = useState<{ libraryId: string; id: string }>();
  const [overlay, setOverlay] = useState<Overlay>();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Polls the companion, because it restarts and the CLI also changes extensions and projects.
  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    let readyBase: string | undefined;
    const schedule = () => {
      if (!live || document.hidden) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void poll(), POLL_MS);
    };
    const poll = async () => {
      if (!live || document.hidden) return;
      let next: Companion;
      if (readyBase) {
        try {
          const library = await fetchLibrary(readyBase);
          next = { status: "ready", base: readyBase, library };
        } catch {
          readyBase = undefined;
          next = await read();
        }
      } else {
        next = await read();
      }
      if (!live) return;
      readyBase = next.status === "ready" ? next.base : undefined;
      setCompanion((current) => settle(current, next));
      schedule();
    };
    const onVisibility = () => {
      if (document.hidden) window.clearTimeout(timer);
      else void poll();
    };
    document.addEventListener("visibilitychange", onVisibility);
    void poll();
    return () => {
      live = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const { status, base, library } = companion;
  const extensions = library?.extensions ?? [];
  const views = collectViews(extensions);
  const project =
    library &&
    pickProject(library.projects, [
      chosen?.libraryId === library.libraryId ? chosen.id : undefined,
      localStorage.getItem(savedProjectKey(library.libraryId)),
    ]);
  const connected = base && library && project ? { base, library, project } : undefined;
  const shortcut = isMacPlatform(navigator.platform) ? "⇧⌘P" : "Ctrl+Shift+P";

  async function refresh() {
    if (!base) return extensions;
    const next = await fetchLibrary(base);
    setCompanion((current) => settle(current, { status: "ready", base, library: next }));
    return next.extensions;
  }
  async function readNow() {
    const next = await read();
    setCompanion((current) => settle(current, next));
    return next;
  }
  function chooseProject(library: Library, next: Project) {
    const { libraryId, projects } = library;
    localStorage.setItem(savedProjectKey(libraryId), next.id);
    setChosen({ libraryId, id: next.id });
    // A project the picker just created is not in the last poll yet.
    if (!projects.some((item) => item.id === next.id)) void readNow();
  }

  function open(next: OverlayRequest) {
    // A command can open the next dialog, which then returns focus to where the first one began.
    setOverlay({ ...next, opener: overlay?.opener ?? document.activeElement });
  }
  function dismiss(kind: Overlay["kind"]) {
    const opener = overlay?.opener;
    // Focus can return only after the modal is gone, because it makes the page inert.
    flushSync(() => setOverlay((current) => (current?.kind === kind ? undefined : current)));
    if (opener instanceof HTMLElement) opener.focus();
  }
  function startTool(target: string) {
    const tool = resolveView(views, target);
    if (!tool || !connected) return false;
    const { library, project } = connected;
    open({ kind: "thread", target: { libraryId: library.libraryId, tool, project } });
    return true;
  }

  const onShortcut = useEffectEvent((event: KeyboardEvent) => {
    const pressed =
      (event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "p";
    if (!pressed || !connected) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat && !document.querySelector("dialog[open]")) open({ kind: "commands" });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Listens on the window, because nothing on this page has focus when it opens.
  useEffect(() => {
    const listen = (event: KeyboardEvent) => onShortcut(event);
    window.addEventListener("keydown", listen, true);
    return () => window.removeEventListener("keydown", listen, true);
  }, []);

  return (
    <section className={cn(host.studio, styles.home)} aria-label={gt`Tools`}>
      <WorkspacePageHeader electron={isElectron} className="border-b border-border">
        <div className={styles.bar}>
          {page === "tools" ? (
            <Button size="icon-sm" variant="ghost" aria-label={gt`Go back`} onClick={onBack}>
              <ArrowLeft />
            </Button>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              aria-label={gt`Back to Tools`}
              onClick={() => onPage("tools")}
            >
              <ArrowLeft />
              {gt`Tools`}
            </Button>
          )}
          {project && (
            <div className={styles.project}>
              <Button
                size="sm"
                variant="ghost"
                className="max-w-full min-w-0"
                aria-label={gt`Switch media project, now ${{ project: project.name }}`}
                onClick={() => open({ kind: "projects" })}
              >
                <FolderOpen />
                <span className="truncate">{project.name}</span>
                <ChevronDown />
              </Button>
            </div>
          )}
        </div>
        <div className={styles.actions}>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Commands`}
            title={gt`Commands (${{ shortcut }})`}
            disabled={!connected}
            onClick={() => open({ kind: "commands" })}
          >
            <Terminal />
          </Button>
          <Button
            size="sm"
            variant="outline"
            aria-label={gt`Extensions`}
            aria-pressed={page === "extensions"}
            onClick={() => onPage(page === "extensions" ? "tools" : "extensions")}
          >
            <Blocks />
            <span className={styles.label}>{gt`Extensions`}</span>
          </Button>
          {base && (
            <Upstream
              base={base}
              openExtensions={page === "extensions" ? undefined : () => onPage("extensions")}
            />
          )}
        </div>
      </WorkspacePageHeader>

      {connected && status !== "ready" && (
        <div className={styles.notice} role="status">
          <Unplug />
          {status === "offline"
            ? gt`The local companion stopped. Start it again to use tools.`
            : companion.error}
        </div>
      )}

      {page === "extensions" ? (
        <div className={styles.extensions}>
          {connected ? (
            <ExtensionManager
              base={connected.base}
              extensions={extensions}
              refresh={refresh}
              openView={(target, changed) => {
                // The manager passes a list only when it opens a tool by itself after the first
                // enable. Show the new tile then, and let the user start the thread.
                if (!changed) return startTool(target);
                onPage("tools");
                return true;
              }}
            />
          ) : (
            <div className={styles.waiting}>
              <CompanionStatus companion={companion} />
            </div>
          )}
        </div>
      ) : (
        <div className={styles.scroll}>
          <div className={styles.content}>
            <div className={styles.heading}>
              <h1>{gt`Tools`}</h1>
              <Button
                size="sm"
                variant="outline"
                disabled={!connected}
                onClick={() => open({ kind: "commands" })}
              >
                <Search />
                {gt`Quick open`}
                <span className={styles.shortcut}>
                  <Kbd>{shortcut}</Kbd>
                </span>
              </Button>
            </div>

            {!connected ? (
              <div className={styles.waiting}>
                <CompanionStatus companion={companion} />
              </div>
            ) : views.length ? (
              <div className={styles.tiles}>
                {views.map((tool) => (
                  <ToolTile key={tool.view.id} tool={tool} start={() => startTool(tool.view.id)} />
                ))}
              </div>
            ) : (
              <div className={styles.waiting}>
                <PageEmptyState
                  icon={<Blocks />}
                  title={gt`No tools are enabled`}
                  description={gt`Enable an extension to add its tools here.`}
                >
                  <Button size="sm" onClick={() => onPage("extensions")}>
                    {gt`Open Extensions`}
                  </Button>
                </PageEmptyState>
              </div>
            )}

            <section className={styles.recents} aria-labelledby="tools-recent">
              <h2 id="tools-recent">{gt`Recent`}</h2>
              {recent.length ? (
                <ul>
                  {describeRecent(recent, library).map((item) => (
                    <li key={item.key}>
                      <button
                        type="button"
                        className={styles.recent}
                        onClick={() => onResume(item.key)}
                      >
                        <ToolGlyph viewId={item.viewId} size={16} />
                        <span className={styles.recentTitle}>{item.title}</span>
                        <span className={styles.recentTool}>{item.tool}</span>
                        <span className={styles.recentProject}>{item.project}</span>
                        <span className={styles.recentTime}>
                          <RelativeTime timestamp={item.updatedAt} />
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p>{gt`Threads you start from a tool appear here.`}</p>
              )}
            </section>
          </div>
        </div>
      )}

      {connected && overlay?.kind === "projects" && (
        <ProjectPicker
          home
          base={connected.base}
          current={connected.project}
          close={() => dismiss("projects")}
          select={(next) => {
            chooseProject(connected.library, next);
            dismiss("projects");
          }}
        />
      )}
      {connected && overlay?.kind === "commands" && (
        <CommandPicker
          base={connected.base}
          project={connected.project}
          commands={collectCommands(extensions)}
          openView={startTool}
          openManager={() => onPage("extensions")}
          openProjects={() => open({ kind: "projects" })}
          close={() => dismiss("commands")}
        />
      )}
      {overlay?.kind === "thread" && (
        <NewThreadDialog
          target={overlay.target}
          companion={companion}
          read={readNow}
          projects={projects}
          defaultProjectKey={defaultProjectKey}
          onCreate={onCreate}
          close={() => dismiss("thread")}
        />
      )}
    </section>
  );
}

function ToolTile({ tool: { extension, view }, start }: { tool: ResolvedView; start: () => void }) {
  const gt = useGT();
  function description() {
    const kind = toolKind(view.id);
    if (kind === "studio") return gt`Edit a timeline and export a cut.`;
    if (kind === "clips") return gt`Cut a video into shorter clips.`;
    return gt`Start a thread with ${{ name: extension.name }}.`;
  }
  return (
    <button type="button" className={styles.tile} onClick={start}>
      <span className={styles.art} aria-hidden>
        <ToolArt viewId={view.id} />
      </span>
      <span className={styles.tileCopy}>
        <span className={styles.tileTitle}>
          <ToolGlyph viewId={view.id} size={18} />
          <strong>{view.title}</strong>
          <ArrowUpRight aria-hidden />
        </span>
        <span className={styles.tileDescription}>{description()}</span>
        {extension.status === "failed" && (
          <span className={styles.tileError}>{gt`Stopped after an error`}</span>
        )}
      </span>
    </button>
  );
}

/** Shown until the companion's library first loads. Polling moves on from here by itself. */
function CompanionStatus({ companion: { status, error } }: { companion: Companion }) {
  const gt = useGT();
  if (status === "offline")
    return (
      <PageEmptyState
        icon={<Unplug />}
        title={gt`The local companion is not running`}
        description={gt`Start it to use tools. This page connects when it is ready.`}
      />
    );
  if (status === "outdated")
    return (
      <PageEmptyState
        icon={<AlertTriangle />}
        title={gt`Update the local companion`}
        description={gt`This version of T3 Code needs companion protocol ${{ hostProtocol }}. Update the companion and restart it.`}
      />
    );
  if (status === "failed")
    return (
      <PageEmptyState
        icon={<AlertTriangle />}
        title={gt`Tools could not open`}
        description={error}
      />
    );
  return (
    <p className={styles.connecting} role="status">
      <LoaderCircle className="motion-safe:animate-spin" />
      {gt`Connecting to tools…`}
    </p>
  );
}
