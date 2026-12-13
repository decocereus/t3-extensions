import { useEffect, useEffectEvent, useState, type CSSProperties, type ReactNode } from "react";
import {
  AlertTriangle,
  Blocks,
  ChevronDown,
  FolderOpen,
  RefreshCw,
  Terminal,
  X,
} from "lucide-react";
import { useGT } from "gt-react";
import { Button } from "~/components/ui/button";
import { fetchCapabilities, fetchExtensions, fetchLibrary, isApiError, message } from "./api";
import { CommandPicker } from "./CommandPicker";
import { ExtensionFrame } from "./ExtensionFrame";
import { ExtensionManager } from "./ExtensionManager";
import { ProjectPicker } from "./ProjectPicker";
import { hostProtocol } from "./registry.generated";
import { Resize, usePanelWidth } from "./Resize";
import { advance, collectCommands, collectViews, resolveView, sessionStamp } from "./state";
import type { ExtensionsResponse, ExtensionSummary, Project } from "./types";
import { Upstream } from "./Upstream";
import styles from "./host.module.css";

const POLL_MS = 2000;

interface Props {
  controls?: ReactNode;
  workspace?: string | undefined;
  close: () => void;
  thread: string;
  brief: (text: string, frame: File) => void;
}

export default function Workspace(props: Props) {
  const gt = useGT();
  const [url, setUrl] = useState("");
  const [width, changeWidth] = usePanelWidth("studio:width", 860);
  const [offline, setOffline] = useState(false);
  const [attempt, setAttempt] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconnect when the local companion restarts.
  useEffect(() => {
    let live = true;
    async function connect() {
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
        if (live) {
          setUrl(info.url);
          setOffline(false);
        }
      } catch {
        if (live) {
          setOffline(true);
          setUrl("");
        }
      }
    }
    void connect();
    const timer = window.setInterval(() => void connect(), 3500);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, []);

  return (
    <section
      className={styles["studio"]}
      aria-label={gt`Project tools`}
      style={{ "--studio-width": width + "px" } as CSSProperties}
    >
      <Resize label={gt`Resize tools`} width={width} change={changeWidth} collapse={props.close} />
      {props.controls && <div className={styles.native}>{props.controls}</div>}
      {url ? (
        <LibraryHost
          key={[url, props.thread, props.workspace, attempt].join()}
          base={url}
          retry={() => setAttempt((count) => count + 1)}
          {...props}
        />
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

type HostProps = Props & { base: string; retry: () => void };
type Library = {
  prefix: string;
  project: Project;
  remembered: boolean;
  snapshot: ExtensionsResponse;
};

function remember(prefix: string, { thread, workspace }: Props, project: Project) {
  localStorage.setItem(prefix + thread, project.id);
  if (workspace) localStorage.setItem(prefix + "workspace:" + workspace, project.id);
}

// Resolves this thread's project once. Its parent remounts it for another thread or a retry.
function LibraryHost(props: HostProps) {
  const gt = useGT();
  const { base, thread, workspace, close, retry } = props;
  const [library, setLibrary] = useState<Library>();
  const [failure, setFailure] = useState<{ outdated: boolean; text: string }>();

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
      return { prefix, project, remembered, snapshot: { revision, extensions } };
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
        <Button size="sm" variant="outline" onClick={close}>
          {gt`Close tools`}
        </Button>
      </div>
    </div>
  );
}

function Tools({ library, ...props }: HostProps & { library: Library }) {
  const gt = useGT();
  const { base, thread, close } = props;
  const { prefix } = library;
  const [project, setProject] = useState(library.project);
  const [{ revision, extensions }, setSnapshot] = useState(library.snapshot);
  const [selected, setSelected] = useState(
    () => localStorage.getItem(prefix + "tool:" + thread) ?? "",
  );
  const [managing, setManaging] = useState(false);
  const [choosing, setChoosing] = useState(!library.remembered);
  const [commandsOpen, setCommandsOpen] = useState(false);

  async function refresh() {
    const next = await fetchExtensions(base);
    setSnapshot((current) => advance(current, next));
    return next.extensions;
  }
  const refreshQuietly = () => void refresh().catch(() => {});
  const poll = useEffectEvent(refreshQuietly);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Polls the companion, because the CLI and crashed workers also change extensions.
  useEffect(() => {
    const timer = window.setInterval(() => poll(), POLL_MS);
    return () => window.clearInterval(timer);
  }, []);

  const views = collectViews(extensions);
  const commands = collectCommands(extensions);
  // The saved choice survives while its extension is off, and returns when it comes back.
  const active = resolveView(views, selected) ?? views[0];
  const showingManager = managing || !active;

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
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={gt`Commands`}
          title={gt`Commands (${{ shortcut: "⇧⌘P" }})`}
          onClick={() => setCommandsOpen(true)}
        >
          <Terminal />
        </Button>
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
        <Upstream base={base} />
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
            brief={props.brief}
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
