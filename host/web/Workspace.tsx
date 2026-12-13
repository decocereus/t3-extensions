import { Upstream } from "./Upstream";
import { useState, useEffect, Suspense, type CSSProperties, type ReactNode } from "react";
import { Blocks, FolderOpen, ChevronDown, X } from "lucide-react";
import { useGT } from "gt-react";
import { Button } from "~/components/ui/button";
import { Resize, usePanelWidth } from "./Resize";
import { ProjectPicker, type Project, type Library } from "./ProjectPicker";
import { call, message } from "./api";
import { plugins } from "./registry.generated";
import styles from "./host.module.css";

export interface ToolProps {
  current: Project;
  url: string;
  brief: (text: string, frame: File) => void;
  close: () => void;
  openTool: (id: string) => void;

  available: string[];
}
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconnect when the local media process restarts.
  useEffect(() => {
    let live = true;
    async function connect() {
      try {
        const info = await fetch("./studio-connect.json", { cache: "no-store" }).then((r) =>
          r.json(),
        );
        if (!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/$/.test(info.url)) throw Error();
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
    const timer = setInterval(connect, 3500);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);
  return (
    <section
      className={styles["studio"]}
      aria-label={gt`Project tools`}
      style={{ "--studio-width": width + "px" } as CSSProperties}
    >
      <Resize
        label={gt`Resize tools`}
        width={width}
        change={changeWidth}
        side="editor"
        collapse={props.close}
      />
      {props.controls && <div className={styles.native}>{props.controls}</div>}
      {url ? (
        <LibraryHost key={url + props.thread} base={url} {...props} />
      ) : (
        <div className={styles["st-empty"]}>
          <Blocks />
          {offline
            ? gt`Start the local companion to open project tools.`
            : gt`Connecting to tools…`}
          <button onClick={props.close}>{gt`Back to thread`}</button>
        </div>
      )}
    </section>
  );
}

function LibraryHost({ base, ...props }: Props & { base: string }) {
  const gt = useGT();
  const [entry, setEntry] = useState<Project>();
  const [library, setLibrary] = useState("");
  const [error, setError] = useState("");
  const [choosing, setChoosing] = useState(false);
  const { workspace, thread } = props;
  const [available, setAvailable] = useState<string[]>([]);
  const [selected, setSelected] = useState("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Resolve the local project binding only after the companion identifies this library.
  useEffect(() => {
    let live = true;
    void call<Library>(base, "projects")
      .then((lib) => {
        if (!live) return;
        const prefix = "studio:binding:" + lib.libraryId + ":";
        const remembered =
          localStorage.getItem(prefix + thread) ??
          (workspace ? localStorage.getItem(prefix + "workspace:" + workspace) : null);
        const ids = plugins.map((p) => p.id).filter((id) => lib.plugins.includes(id));
        if (!ids.length) throw Error("No matching plugins");
        setAvailable(ids);
        setSelected(localStorage.getItem(prefix + "tool:" + thread) ?? "");
        const found = lib.projects.find((item) => item.id === remembered);
        const first = found ?? lib.projects[0];
        if (first && (found || (!remembered && lib.projects.length === 1)))
          localStorage.setItem(prefix + thread, first.id);
        setEntry(first);
        setLibrary(prefix);
        if (!found && (remembered || lib.projects.length > 1)) setChoosing(true);
      })
      .catch((e) => {
        if (live) setError(message(e));
      });
    return () => {
      live = false;
    };
  }, [base, workspace, thread]);
  if (!entry)
    return (
      <div className={styles["st-empty"]}>
        {error ? gt`Restart the companion to load projects.` : gt`Opening tools…`}
        <Button onClick={props.close}>{gt`Close tools`}</Button>
      </div>
    );
  const enabled = plugins.filter((p) => available.includes(p.id));
  const current = enabled.find((p) => p.id === selected) ?? enabled[0]!;
  const { Page } = current;
  const projectBase = entry.id === "default" ? base : base + "project/" + entry.id + "/";
  function openTool(id: string) {
    if (available.includes(id)) {
      setSelected(id);
      localStorage.setItem(library + "tool:" + thread, id);
    }
  }
  const endpoint = (id: string) => projectBase + "plugins/" + id + "/";
  return (
    <div className={styles.layout}>
      <div className={styles.toolbar}>
        <button
          className={styles.project}
          onClick={() => setChoosing(true)}
          aria-label={gt`Open projects`}
        >
          <FolderOpen />
          <span>{entry.name}</span>
          <ChevronDown />
        </button>
        <nav aria-label={gt`Project tools`}>
          {enabled.map(({ name, id }) => (
            <button key={id} aria-pressed={id === current.id} onClick={() => openTool(id)}>
              {name}
            </button>
          ))}
        </nav>
        <Upstream base={base} />
        <Button size="icon-sm" variant="ghost" aria-label={gt`Close tools`} onClick={props.close}>
          <X />
        </Button>
      </div>
      <div className={styles.surface}>
        <Suspense fallback={<div className={styles["st-empty"]}>{gt`Loading…`}</div>}>
          <Page
            key={entry.id + ":" + current.id}
            current={entry}
            url={endpoint(current.id)}
            brief={props.brief}
            close={props.close}
            openTool={openTool}
            available={available}
          />
        </Suspense>
      </div>
      {choosing && (
        <ProjectPicker
          base={base}
          current={entry}
          close={() => setChoosing(false)}
          select={(item) => {
            localStorage.setItem(library + thread, item.id);
            if (workspace) localStorage.setItem(library + "workspace:" + workspace, item.id);
            setEntry(item);
            setChoosing(false);
          }}
        />
      )}
    </div>
  );
}
