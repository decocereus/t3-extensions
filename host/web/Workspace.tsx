import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Blocks,
  ChevronDown,
  FolderOpen,
  MessageSquare,
  Pin,
  RefreshCw,
  Terminal,
  X,
} from "lucide-react";
import { useGT } from "gt-react";
import { Button } from "~/components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { cn } from "~/lib/utils";
import { fetchCapabilities, fetchExtensions, fetchLibrary, isApiError, message } from "./api";
import { CommandPicker } from "./CommandPicker";
import { ExtensionFrame } from "./ExtensionFrame";
import { ExtensionManager } from "./ExtensionManager";
import { ProjectPicker } from "./ProjectPicker";
import { hostProtocol } from "./registry.generated";
import { Resize, SplitResize, useChatShare, usePanelWidth } from "./Resize";
import { advance, collectCommands, collectViews, resolveView, sessionStamp } from "./state";
import { ToolGlyph } from "./ToolArt";
import type { ToolBinding } from "./toolThreads";
import {
  attachableBinding,
  forwardBrief,
  rebindProject,
  resolveHandoffTarget,
  resolveToolThreadState,
  splitToolBasis,
  toolFrameKey,
  toolHostKey,
  toolLayout,
  toolViewTitle,
  upsertProject,
  type ToolHandoff,
} from "./toolThreadState";
import type { ExtensionsResponse, ExtensionSummary, Project } from "./types";
import { Upstream } from "./Upstream";
import styles from "./host.module.css";

const POLL_MS = 2000;

type ToolThreadProps = {
  binding: ToolBinding;
  title: string;
  chatOpen: boolean;
  /** The pane has no room for a split, so the chat and the tool take turns. */
  narrow?: boolean | undefined;
  toggleChat: () => void;
  openHome: () => void;
  openExtensions: () => void;
  updateBinding: (binding: ToolBinding) => void;
};

interface Props {
  controls?: ReactNode;
  workspace?: string | undefined;
  close: () => void;
  thread: string;
  brief: (text: string, frame: File, extensionId?: string) => void;
  /** Attaches the active tool in the normal panel to this thread, making it a tool thread. */
  attach?: ((binding: ToolBinding) => void) | undefined;
  toolThread?: ToolThreadProps | undefined;
  /** False while T3 keeps a hidden tool mounted. */
  visible?: boolean | undefined;
}

export default function Workspace(props: Props) {
  const gt = useGT();
  const { toolThread } = props;
  const layout = toolThread && toolLayout(toolThread);
  const [url, setUrl] = useState("");
  const [width, changeWidth] = usePanelWidth("studio:width", 860);
  const [chatShare, changeChatShare] = useChatShare();
  const [offline, setOffline] = useState(false);
  const [attempt, setAttempt] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconnect when the local companion restarts.
  useEffect(() => {
    let live = true;
    let connected = false;
    let timer: number | undefined;
    const schedule = () => {
      if (!live || document.hidden) return;
      window.clearTimeout(timer);
      // Poll rapidly while disconnected; back off once connected since tool polls detect restarts.
      timer = window.setTimeout(() => void connect(), connected ? 15000 : 3500);
    };
    async function connect() {
      if (!live || document.hidden) return;
      try {
        const info = (await fetch("./studio-connect.json", { cache: "no-store" }).then((r) =>
          r.json(),
        )) as { url?: unknown };
        if (
          typeof info.url !== "string" ||
          !/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/$/.test(info.url)
        ) {
          throw Error("Invalid companion connection.");
        }
        connected = true;
        if (live) {
          setUrl(info.url);
          setOffline(false);
        }
      } catch {
        connected = false;
        if (live) {
          setOffline(true);
          setUrl("");
        }
      }
      schedule();
    }
    const onVisibility = () => {
      if (document.hidden) window.clearTimeout(timer);
      else void connect();
    };
    document.addEventListener("visibilitychange", onVisibility);
    void connect();
    return () => {
      live = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  return (
    <section
      className={styles["studio"]}
      data-layout={layout}
      aria-label={gt`Project tools`}
      style={
        {
          "--studio-width": layout === "split" ? splitToolBasis(chatShare) : width + "px",
        } as CSSProperties
      }
    >
      {layout === "split" && (
        <SplitResize
          label={gt`Resize chat and tool`}
          description={gt`Press the Left or Right Arrow key to resize. Press Enter to close the tool.`}
          hint={gt`Drag to resize. Double-click to close the tool.`}
          share={chatShare}
          change={changeChatShare}
          collapse={props.close}
        />
      )}
      {!layout && (
        <Resize
          label={gt`Resize tools`}
          description={gt`Press the Left or Right Arrow key to resize. Press Enter to close tools.`}
          width={width}
          change={changeWidth}
          collapse={props.close}
        />
      )}
      {props.controls && <div className={styles.native}>{props.controls}</div>}
      {url ? (
        toolThread ? (
          <ToolLibraryHost
            key={toolHostKey(url, props.thread, attempt)}
            base={url}
            retry={() => setAttempt((count) => count + 1)}
            {...props}
            toolThread={toolThread}
          />
        ) : (
          <LibraryHost
            key={[url, props.thread, props.workspace, attempt].join()}
            base={url}
            retry={() => setAttempt((count) => count + 1)}
            {...props}
          />
        )
      ) : toolThread ? (
        <ClosableTool split={layout === "split"} close={props.close}>
          <div className={styles["st-empty"]}>
            <Blocks />
            {offline ? gt`Start the local companion to use tools.` : gt`Connecting to tools…`}
            <Button size="sm" onClick={toolThread.openHome}>
              <ArrowLeft />
              {gt`Back to Tools`}
            </Button>
          </div>
        </ClosableTool>
      ) : (
        <div className={styles["st-empty"]}>
          <Blocks />
          {offline ? gt`Start the local companion to use tools.` : gt`Connecting to tools…`}
          <Button size="sm" variant="outline" onClick={props.close}>
            {gt`Back to thread`}
          </Button>
        </div>
      )}
    </section>
  );
}

/** Leaves only the chat. The thread header can reopen the tool. */
function CloseTool({
  name,
  split,
  close,
}: {
  name?: string | undefined;
  split: boolean;
  close: () => void;
}) {
  const gt = useGT();
  const label = name ? gt`Close ${{ name }}` : gt`Close tool`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<Button size="icon-sm" variant="ghost" aria-label={label} onClick={close} />}
      >
        <X />
      </TooltipTrigger>
      <TooltipPopup side="bottom">{split ? gt`${{ label }} and expand chat` : label}</TooltipPopup>
    </Tooltip>
  );
}

function CommandsButton({ disabled = false, open }: { disabled?: boolean; open: () => void }) {
  const gt = useGT();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Commands`}
            disabled={disabled}
            onClick={open}
          />
        }
      >
        <Terminal />
      </TooltipTrigger>
      <TooltipPopup side="bottom">{gt`Commands (${{ shortcut: "⇧⌘P" }})`}</TooltipPopup>
    </Tooltip>
  );
}

/** Gives a tool thread its close button before the tool's own toolbar can load. */
function ClosableTool({
  children,
  ...button
}: {
  children: ReactNode;
  split: boolean;
  close: () => void;
}) {
  return (
    <div className={styles.layout}>
      <div className={cn(styles.toolbar, styles.toolToolbar, styles.closeOnly)}>
        <CloseTool {...button} />
      </div>
      <div className={styles.surface}>{children}</div>
    </div>
  );
}

type HostProps = Props & { base: string; retry: () => void };
type ToolHostProps = HostProps & { toolThread: ToolThreadProps };
type Library = {
  libraryId: string;
  prefix: string;
  project: Project;
  remembered: boolean;
  snapshot: ExtensionsResponse;
};
type ToolLibrary = {
  libraryId: string;
  projects: Project[];
  snapshot: ExtensionsResponse;
};
type ConnectionFailure = { outdated: boolean; text: string };

function ConnectionStatus({
  base,
  failure,
  retry,
  close,
  openHome,
}: {
  base: string;
  failure?: ConnectionFailure | undefined;
  retry: () => void;
  close?: (() => void) | undefined;
  openHome?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <div className={styles["st-empty"]} role={failure ? "alert" : "status"}>
      {failure ? (
        <>
          <AlertTriangle />
          <strong>
            {failure.outdated ? gt`Update the local companion` : gt`Tools could not open`}
          </strong>
          <small className={styles.errorDetail}>
            {failure.outdated
              ? gt`This version of T3 Code needs companion protocol ${{ hostProtocol }}. Update the companion and restart it.`
              : failure.text}
          </small>
        </>
      ) : (
        gt`Opening tools…`
      )}
      <div className={styles["st-row"]}>
        {failure && (
          <Button size="sm" onClick={retry}>
            <RefreshCw />
            {gt`Retry`}
          </Button>
        )}
        {failure?.outdated && <Upstream base={base} />}
        {openHome && (
          <Button size="sm" variant="outline" onClick={openHome}>
            <ArrowLeft />
            {gt`Back to Tools`}
          </Button>
        )}
        {close && (
          <Button size="sm" variant="outline" onClick={close}>
            {gt`Close tools`}
          </Button>
        )}
      </div>
    </div>
  );
}

function remember(prefix: string, { thread, workspace }: Props, project: Project) {
  localStorage.setItem(prefix + thread, project.id);
  if (workspace) localStorage.setItem(prefix + "workspace:" + workspace, project.id);
}

// Resolves this thread's project once. Its parent remounts it for another thread or a retry.
function LibraryHost(props: HostProps) {
  const { base, thread, workspace, close, retry } = props;
  const [library, setLibrary] = useState<Library>();
  const [failure, setFailure] = useState<ConnectionFailure>();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Opens the companion connection and reads its library.
  useEffect(() => {
    let live = true;
    async function connect(): Promise<Library | null> {
      const { protocol } = await fetchCapabilities(base);
      if (protocol !== hostProtocol) return null;
      const { libraryId, projects, revision, extensions } = await fetchLibrary(base);
      const prefix = "studio:binding:" + libraryId + ":";
      const saved =
        localStorage.getItem(prefix + thread) ??
        (workspace ? localStorage.getItem(prefix + "workspace:" + workspace) : null);
      const found = projects.find((item) => item.id === saved);
      const project = found ?? projects[0];
      if (!project) throw new Error("The companion has no projects.");
      const remembered = Boolean(found) || (!saved && projects.length === 1);
      if (remembered) localStorage.setItem(prefix + thread, project.id);
      return { libraryId, prefix, project, remembered, snapshot: { revision, extensions } };
    }
    connect().then(
      (next) => {
        if (!live) return;
        if (next) setLibrary(next);
        else setFailure({ outdated: true, text: "" });
      },
      (cause: unknown) => {
        // Companions without this protocol have no capabilities route.
        const outdated = isApiError(cause) && [404, 426].includes(cause.status);
        if (live) setFailure({ outdated, text: message(cause) });
      },
    );
    return () => {
      live = false;
    };
  }, [base, thread, workspace]);

  if (library) return <Tools {...props} library={library} />;
  return <ConnectionStatus base={base} failure={failure} retry={retry} close={close} />;
}

// Connects a tool thread without reading or writing ordinary workspace defaults.
function ToolLibraryHost(props: ToolHostProps) {
  const { base, close, retry, toolThread } = props;
  const [library, setLibrary] = useState<ToolLibrary>();
  const [failure, setFailure] = useState<ConnectionFailure>();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Opens the companion connection and loads the library for this tool thread.
  useEffect(() => {
    let live = true;
    async function connect(): Promise<ToolLibrary | null> {
      const { protocol } = await fetchCapabilities(base);
      if (protocol !== hostProtocol) return null;
      const { libraryId, projects, revision, extensions } = await fetchLibrary(base);
      return { libraryId, projects, snapshot: { revision, extensions } };
    }
    connect().then(
      (next) => {
        if (!live) return;
        if (next) setLibrary(next);
        else setFailure({ outdated: true, text: "" });
      },
      (cause: unknown) => {
        const outdated = isApiError(cause) && [404, 426].includes(cause.status);
        if (live) setFailure({ outdated, text: message(cause) });
      },
    );
    return () => {
      live = false;
    };
  }, [base]);

  if (library) return <ToolWorkspace {...props} library={library} />;
  return (
    <ClosableTool split={toolLayout(toolThread) === "split"} close={close}>
      <ConnectionStatus
        base={base}
        failure={failure}
        retry={retry}
        openHome={toolThread.openHome}
      />
    </ClosableTool>
  );
}

function ToolWorkspace({ library, ...props }: ToolHostProps & { library: ToolLibrary }) {
  const gt = useGT();
  const { base, close, toolThread } = props;
  const [libraryId, setLibraryId] = useState(library.libraryId);
  const [projects, setProjects] = useState(library.projects);
  const [{ revision, extensions }, setSnapshot] = useState(library.snapshot);
  const [handoff, setHandoff] = useState<ToolHandoff | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [commandsOpen, setCommandsOpen] = useState(false);

  async function refresh() {
    const next = await fetchExtensions(base);
    setSnapshot((current) => advance(current, next));
    return next.extensions;
  }
  async function refreshLibrary() {
    const next = await fetchLibrary(base);
    setLibraryId(next.libraryId);
    setProjects(next.projects);
    setSnapshot((current) =>
      advance(current, { revision: next.revision, extensions: next.extensions }),
    );
  }
  const refreshQuietly = () => void refresh().catch(() => {});
  const poll = useEffectEvent(refreshQuietly);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Polls the companion, because the CLI and crashed workers also change extensions.
  useEffect(() => {
    const tick = () => {
      if (!document.hidden) poll();
    };
    const onVisibility = () => {
      if (!document.hidden) poll();
    };
    const timer = window.setInterval(tick, POLL_MS);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const commands = collectCommands(extensions);
  const resolution = resolveToolThreadState({
    libraryId,
    projects,
    extensions,
    binding: toolThread.binding,
    handoff,
  });
  const project =
    resolution.status === "ready" ||
    resolution.status === "extension-disabled" ||
    resolution.status === "extension-missing"
      ? resolution.project
      : undefined;
  const split = toolLayout(toolThread) === "split";
  const viewTitle = toolViewTitle(extensions, resolution.viewId);
  // The chat's own header already names the thread in a split.
  const displayTitle = (!split && toolThread.title.trim()) || viewTitle || resolution.viewId;
  const activeStatus =
    resolution.status === "ready" ? resolution.active.extension.status : undefined;

  function openView(target: string, list: ExtensionSummary[] = extensions) {
    const next = resolveHandoffTarget(toolThread.binding, list, target);
    if (!next.accepted) return false;
    setHandoff(next.handoff);
    return true;
  }

  function returnToOriginal() {
    setHandoff(null);
  }

  function selectProject(next: Project) {
    if (!next.id) return;
    setProjects((current) => upsertProject(current, next));
    toolThread.updateBinding(rebindProject(toolThread.binding, libraryId, next.id));
    setChoosing(false);
  }

  return (
    <div
      className={styles.layout}
      onKeyDown={(event) => {
        if (
          project &&
          (event.metaKey || event.ctrlKey) &&
          event.shiftKey &&
          event.key.toLowerCase() === "p"
        ) {
          event.preventDefault();
          event.stopPropagation();
          setCommandsOpen(true);
        }
      }}
    >
      <div className={cn(styles.toolbar, styles.toolToolbar)}>
        <button
          type="button"
          className={styles.backBtn}
          aria-label={gt`Back to Tools`}
          onClick={toolThread.openHome}
        >
          <ArrowLeft />
          <span className={styles.backBtnLabel}>{gt`Tools`}</span>
        </button>
        <button
          type="button"
          className={styles.project}
          onClick={() => setChoosing(true)}
          aria-label={gt`Switch project`}
        >
          <FolderOpen />
          <span>{project ? project.name : gt`Choose project`}</span>
          <ChevronDown />
        </button>
        <div className={styles.threadTitle}>
          <span className={styles.toolGlyph} aria-hidden="true">
            <ToolGlyph viewId={resolution.viewId} size={16} />
          </span>
          {(activeStatus === "failed" || activeStatus === "draining") && (
            <span className={styles.tabDot} data-tone={activeStatus} />
          )}
          <span className={styles.threadTitleText}>{displayTitle}</span>
        </div>
        {resolution.returnTarget && (
          <button
            type="button"
            className={styles.handoffReturn}
            aria-label={gt`Back to ${{ tool: resolution.returnTarget.title }}`}
            onClick={returnToOriginal}
          >
            <ArrowLeft />
            <span>{gt`Back to ${{ tool: resolution.returnTarget.title }}`}</span>
          </button>
        )}
        <Tooltip>
          <TooltipTrigger
            // The toolbar styles only buttons without a slot, and this one is not a T3 Button.
            data-slot={undefined}
            render={
              <button
                type="button"
                className={styles.chatToggle}
                aria-label={gt`Chat`}
                aria-pressed={split}
                onClick={toolThread.toggleChat}
              />
            }
          >
            <MessageSquare />
            <span className={styles.chatBtnLabel}>{gt`Chat`}</span>
          </TooltipTrigger>
          <TooltipPopup side="bottom">{split ? gt`Hide chat` : gt`Show chat`}</TooltipPopup>
        </Tooltip>
        <CommandsButton disabled={!project} open={() => setCommandsOpen(true)} />
        <button
          type="button"
          className={styles.extensionsBtn}
          aria-label={gt`Extensions`}
          onClick={toolThread.openExtensions}
        >
          <Blocks />
          <span className={styles.extBtnLabel}>{gt`Extensions`}</span>
        </button>
        <Upstream base={base} openExtensions={toolThread.openExtensions} />
        <CloseTool name={viewTitle} split={split} close={close} />
      </div>

      <div className={styles.surface}>
        {resolution.status === "ready" ? (
          <ExtensionFrame
            key={toolFrameKey(resolution.project.id, resolution.active.view.id)}
            base={base}
            protocol={hostProtocol}
            extension={resolution.active.extension}
            view={resolution.active.view}
            project={resolution.project}
            available={extensions.filter((item) => item.enabled).map((item) => item.id)}
            stamp={sessionStamp(revision, resolution.active.extension)}
            refresh={refreshQuietly}
            visible={props.visible ?? true}
            brief={forwardBrief(props.brief, resolution.active.extension)}
            openView={openView}
            commandView={(id) => commands.find(({ command }) => command.id === id)?.command.view}
            close={close}
            openManager={toolThread.openExtensions}
          />
        ) : resolution.status === "library-mismatch" ? (
          <div className={styles["st-empty"]} role="alert">
            <FolderOpen />
            <strong>{gt`Project belongs to another library`}</strong>
            <small className={styles.errorDetail}>
              {gt`This thread is linked to a different companion library. Choose a project here to rebind this thread.`}
            </small>
            <div className={styles["st-row"]}>
              <Button size="sm" onClick={() => setChoosing(true)}>
                <FolderOpen />
                {gt`Choose project`}
              </Button>
              <Button size="sm" variant="outline" onClick={toolThread.openHome}>
                <ArrowLeft />
                {gt`Back to Tools`}
              </Button>
            </div>
          </div>
        ) : resolution.status === "project-missing" ? (
          <div className={styles["st-empty"]} role="alert">
            <FolderOpen />
            <strong>{gt`Project not found`}</strong>
            <small className={styles.errorDetail}>
              {gt`The project linked to this thread is no longer in this library. Choose another project or create one.`}
            </small>
            <div className={styles["st-row"]}>
              <Button size="sm" onClick={() => setChoosing(true)}>
                <FolderOpen />
                {gt`Choose project`}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void refreshLibrary().catch(() => {})}
              >
                <RefreshCw />
                {gt`Retry`}
              </Button>
              <Button size="sm" variant="outline" onClick={toolThread.openHome}>
                <ArrowLeft />
                {gt`Back to Tools`}
              </Button>
            </div>
          </div>
        ) : resolution.status === "extension-disabled" ? (
          <div className={styles["st-empty"]} role="alert">
            <Blocks />
            <strong>{gt`${{ name: resolution.extension.name }} is turned off`}</strong>
            <small className={styles.errorDetail}>
              {gt`Turn on ${{ name: resolution.extension.name }} in Extensions to open ${{ tool: resolution.view.title }} in this thread.`}
            </small>
            <div className={styles["st-row"]}>
              <Button size="sm" onClick={toolThread.openExtensions}>
                <Blocks />
                {gt`Manage extensions`}
              </Button>
              {resolution.returnTarget && (
                <Button size="sm" variant="outline" onClick={returnToOriginal}>
                  <ArrowLeft />
                  {gt`Back to ${{ tool: resolution.returnTarget.title }}`}
                </Button>
              )}
              <Button size="sm" variant="outline" onClick={toolThread.openHome}>
                <ArrowLeft />
                {gt`Back to Tools`}
              </Button>
            </div>
          </div>
        ) : (
          <div className={styles["st-empty"]} role="alert">
            <Blocks />
            <strong>{gt`Tool extension is missing`}</strong>
            <small className={styles.errorDetail}>
              {gt`The extension providing ${{ viewId: resolution.viewId }} is not installed. Install it in Extensions to open this thread.`}
            </small>
            <div className={styles["st-row"]}>
              <Button size="sm" onClick={toolThread.openExtensions}>
                <Blocks />
                {gt`Manage extensions`}
              </Button>
              {resolution.returnTarget && (
                <Button size="sm" variant="outline" onClick={returnToOriginal}>
                  <ArrowLeft />
                  {gt`Back to ${{ tool: resolution.returnTarget.title }}`}
                </Button>
              )}
              <Button size="sm" variant="outline" onClick={toolThread.openHome}>
                <ArrowLeft />
                {gt`Back to Tools`}
              </Button>
            </div>
          </div>
        )}
      </div>

      {choosing && (
        <ProjectPicker
          base={base}
          current={project ?? { id: "", name: gt`Loading projects…`, path: "" }}
          close={() => setChoosing(false)}
          select={selectProject}
        />
      )}
      {commandsOpen && project && (
        <CommandPicker
          base={base}
          project={project}
          commands={commands}
          openView={openView}
          openManager={toolThread.openExtensions}
          openProjects={() => setChoosing(true)}
          close={() => setCommandsOpen(false)}
        />
      )}
    </div>
  );
}

function Tools({ library, ...props }: HostProps & { library: Library }) {
  const gt = useGT();
  const { base, thread, close, attach } = props;
  const { libraryId, prefix } = library;
  const [project, setProject] = useState(library.project);
  const [{ revision, extensions }, setSnapshot] = useState(library.snapshot);
  const [selected, setSelected] = useState(
    () => localStorage.getItem(prefix + "tool:" + thread) ?? "",
  );
  const [managing, setManaging] = useState(false);
  const [choosing, setChoosing] = useState(!library.remembered);
  const [commandsOpen, setCommandsOpen] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const attached = useRef(false);

  async function refresh() {
    const next = await fetchExtensions(base);
    setSnapshot((current) => advance(current, next));
    return next.extensions;
  }
  const refreshQuietly = () => void refresh().catch(() => {});
  const poll = useEffectEvent(refreshQuietly);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Polls the companion, because the CLI and crashed workers also change extensions.
  useEffect(() => {
    const tick = () => {
      if (!document.hidden) poll();
    };
    const onVisibility = () => {
      if (!document.hidden) poll();
    };
    const timer = window.setInterval(tick, POLL_MS);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const views = collectViews(extensions);
  const commands = collectCommands(extensions);
  // The saved choice survives while its extension is off, and returns when it comes back.
  const active = resolveView(views, selected) ?? views[0];
  const showingManager = managing || !active;
  const binding =
    attach && !showingManager ? attachableBinding(libraryId, project.id, active.view.id) : null;

  function attachThread() {
    if (!attach || !binding || attached.current) return;
    attached.current = true;
    setAttaching(true);
    try {
      attach(binding);
    } catch (error) {
      attached.current = false;
      setAttaching(false);
      throw error;
    }
  }

  function openView(target: string, list: ExtensionSummary[] = extensions) {
    const found = resolveView(collectViews(list), target);
    if (!found) return false;
    setSelected(found.view.id);
    setManaging(false);
    localStorage.setItem(prefix + "tool:" + thread, found.view.id);
    return true;
  }

  return (
    <div
      className={styles.layout}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "p") {
          event.preventDefault();
          event.stopPropagation();
          setCommandsOpen(true);
        }
      }}
    >
      <div className={styles.toolbar}>
        <button
          type="button"
          className={styles.project}
          onClick={() => setChoosing(true)}
          aria-label={gt`Switch project`}
        >
          <FolderOpen />
          <span>{project.name}</span>
          <ChevronDown />
        </button>
        <nav className={styles.viewTabs} aria-label={gt`Tools`}>
          {views.map(({ extension: { status }, view }) => (
            <button
              key={view.id}
              type="button"
              aria-pressed={!showingManager && active.view.id === view.id}
              onClick={() => openView(view.id)}
            >
              {(status === "failed" || status === "draining") && (
                <span className={styles.tabDot} data-tone={status} />
              )}
              {view.title}
            </button>
          ))}
        </nav>
        {binding && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Make this a tool thread`}
                  disabled={attaching}
                  onClick={attachThread}
                />
              }
            >
              <Pin />
            </TooltipTrigger>
            <TooltipPopup side="bottom">{gt`Make this a tool thread`}</TooltipPopup>
          </Tooltip>
        )}
        <CommandsButton open={() => setCommandsOpen(true)} />
        <button
          type="button"
          className={styles.extensionsBtn}
          aria-label={gt`Extensions`}
          aria-pressed={showingManager}
          onClick={() => setManaging(!showingManager)}
        >
          <Blocks />
          <span className={styles.extBtnLabel}>{gt`Extensions`}</span>
        </button>
        <Upstream
          base={base}
          openExtensions={showingManager ? undefined : () => setManaging(true)}
        />
        <Button size="icon-sm" variant="ghost" aria-label={gt`Close tools`} onClick={close}>
          <X />
        </Button>
      </div>

      <div className={styles.surface}>
        {showingManager ? (
          <ExtensionManager
            base={base}
            extensions={extensions}
            refresh={refresh}
            openView={openView}
          />
        ) : (
          <ExtensionFrame
            key={project.id + active.view.id}
            base={base}
            protocol={hostProtocol}
            extension={active.extension}
            view={active.view}
            project={project}
            available={extensions.filter((item) => item.enabled).map((item) => item.id)}
            stamp={sessionStamp(revision, active.extension)}
            refresh={refreshQuietly}
            visible={props.visible ?? true}
            brief={forwardBrief(props.brief, active.extension)}
            openView={openView}
            commandView={(id) => commands.find(({ command }) => command.id === id)?.command.view}
            close={close}
            openManager={() => setManaging(true)}
          />
        )}
      </div>

      {choosing && (
        <ProjectPicker
          base={base}
          current={project}
          close={() => setChoosing(false)}
          select={(next) => {
            remember(prefix, props, next);
            setProject(next);
            setChoosing(false);
          }}
        />
      )}
      {commandsOpen && (
        <CommandPicker
          base={base}
          project={project}
          commands={commands}
          openView={openView}
          openManager={() => setManaging(true)}
          openProjects={() => setChoosing(true)}
          close={() => setCommandsOpen(false)}
        />
      )}
    </div>
  );
}
