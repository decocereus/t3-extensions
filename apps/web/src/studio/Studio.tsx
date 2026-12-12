import type { ReactNode, CSSProperties } from "react";
import { Resize, useStudioWidth } from "./Resize";
import { ProjectPicker, type Project, type Library } from "./ProjectPicker";
import { ExportDialog } from "./ExportDialog";
import { AudioPreview, Mixer } from "./Audio";
import { Music2, ChevronDown } from "lucide-react";
import { randomUUID } from "../lib/utils";
import { Button } from "../components/ui/button";
import { Switch } from "../components/ui/switch";
import { toastManager } from "../components/ui/toast";
import { GenerationStatus } from "./GenerationStatus";
import { useGT } from "gt-react";
import styles from "./studio.module.css";
import { ToolButton } from "./ToolButton";
import { useEffectEvent, useEffect, useRef, useState } from "react";
import {
  PanelLeft,
  StepForward,
  StepBack,
  Clapperboard,
  Undo2,
  Redo2,
  Settings2,
  X,
  Upload,
  Download,
  Folder,
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Maximize2,
  Volume2,
  VolumeX,
  Video,
  Plus,
  Film,
  MessageSquarePlus,
  Check,
} from "lucide-react";
import { Generate, ModelPicker } from "./Generate";
import { Timeline } from "./Timeline";
import { call, message } from "./api";
import {
  isGenerating,
  frames,
  layout,
  models,
  timecode,
  validRatio,
  type Snapshot,
  type Cut,
  type Asset,
} from "./model";

interface Props {
  controls?: ReactNode;
  workspace?: string | undefined;
  close: () => void;
  thread: string;
  brief: (text: string, frame: File) => void;
}

export default function Studio(props: Props) {
  const gt = useGT();
  const [url, setUrl] = useState("");
  const [width, changeWidth] = useStudioWidth("studio:width", 860);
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
      aria-label={gt`Studio`}
      style={{ "--studio-width": width + "px" } as CSSProperties}
    >
      <Resize
        label={gt`Resize Studio`}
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
          <Clapperboard />
          {offline
            ? gt`Open Start Studio.command to connect the local editor.`
            : gt`Connecting to Studio…`}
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
        {error ? gt`Restart the Studio companion to load video projects.` : gt`Opening Studio…`}
        <Button onClick={props.close}>{gt`Close Studio`}</Button>
      </div>
    );
  return (
    <>
      <Editor
        {...props}
        key={entry.id}
        url={entry.id === "default" ? base : base + "project/" + entry.id + "/"}
        current={entry}
        choose={() => setChoosing(true)}
      />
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
    </>
  );
}
type Moment = { cut: Cut; time: number };
function Editor({
  url,
  close,
  brief,
  current,
  choose,
}: Props & { url: string; current: Project; choose: () => void }) {
  const gt = useGT();
  const [view] = useState(() => randomUUID());
  const handled = useRef("");
  const saving = useRef(false);
  const editor = useRef<HTMLDivElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<Snapshot>();
  const latest = useRef<Snapshot | undefined>(undefined);
  const [history, setHistory] = useState<{ undo: Moment[]; redo: Moment[] }>({
    undo: [],
    redo: [],
  });
  const [hidden, setBinHidden] = useState(
    () => localStorage.getItem("studio:mediaHidden") === "true",
  );
  const [binWidth, changeBinWidth] = useStudioWidth("studio:mediaWidth", 235);
  function setHidden(value: boolean) {
    setBinHidden(value);
    localStorage.setItem("studio:mediaHidden", String(value));
  }
  const [exportOpen, setExportOpen] = useState(false);
  const [mixOpen, setMixOpen] = useState(false);
  const [insert, setInsert] = useState(false);

  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [dismissedExport, setDismissedExport] = useState("");
  const [notice, setNotice] = useState("");
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [mute, setMute] = useState(false);
  const [settings, setSettings] = useState(false);
  const [enabled, setEnabled] = useState(() => localStorage.getItem("studio:enabled") === "yes");
  const [model, setModel] = useState(() => localStorage.getItem("studio:model") || models[0]!.id);
  const [generate, setGenerate] = useState(false);
  const [fault, setFault] = useState("");
  const video = useRef<HTMLVideoElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const request = useRef(0);
  const project = data?.cut ?? { ratio: "16:9", clips: [] };
  const { clips, total } = layout(project);
  const active = clips.find((c) => time < c.until) ?? clips.at(-1);
  const src = active ? url + "media/" + active.asset + "/preview.mp4" : "";
  const playerPosition = active
    ? Math.min(active.end - 0.00001, active.start + Math.max(0, time - active.offset))
    : 0;
  function seek(next: number) {
    setPlaying(false);
    const position = Math.max(0, Math.min(total, next));
    setTime(position);
    const node = video.current;
    if (node && active && position >= active.offset && position <= active.until) {
      node.pause();
      node.currentTime = Math.min(active.end - 0.00001, active.start + position - active.offset);
    }
  }
  function update(s: Snapshot) {
    latest.current = s;
    setData(s);
  }
  async function refresh() {
    if (saving.current) return;
    const seq = ++request.current;
    try {
      const s = await call<Snapshot>(url, "state/" + view);
      if (request.current !== seq) return;
      setFault("");
      const old = latest.current;
      if (
        old &&
        old.job?.key === s.job?.key &&
        isGenerating(old.job) &&
        s.job?.status === "complete"
      ) {
        toastManager.add({
          type: "success",
          title: gt`Video ready in Studio`,
          description: s.job.name,
        });
      }
      if (old && old.revision !== s.revision) {
        setHistory((h) => ({ undo: [...h.undo.slice(-199), { cut: old.cut, time }], redo: [] }));
        setPlaying(false);
        setTime(Math.min(time, layout(s.cut).total));
        setNotice(gt`Timeline updated from disk. Undo to restore the previous cut.`);
      }
      const command = s.transport;
      if (command && command.id !== handled.current && command.revision === s.revision) {
        handled.current = command.id;
        if (command.action === "seek" && command.seconds !== undefined) {
          setPlaying(false);
          setTime(command.seconds);
        } else {
          if (command.action === "play" && time >= total) setTime(0);
          setPlaying(command.action === "play");
        }
        void call(url, "ack", { view, id: command.id }).catch(() => {
          handled.current = "";
        });
      }
      if (
        !old ||
        old.revision !== s.revision ||
        old.assets.length !== s.assets.length ||
        JSON.stringify(old.job) !== JSON.stringify(s.job) ||
        JSON.stringify(old.output) !== JSON.stringify(s.output)
      )
        update(s);
      else latest.current = s;
    } catch (e) {
      if (seq === request.current) setFault(message(e));
    }
  }
  const pollDisk = useEffectEvent(refresh);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read timeline changes made on disk by the agent.
  useEffect(() => {
    let stopped = false;
    let timer: number;
    async function poll() {
      await pollDisk();
      if (!stopped) timer = window.setTimeout(poll, latest.current?.transport ? 220 : 800);
    }
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
      request.current++;
      void call(url, "revoke", { view }).catch(() => {});
    };
  }, [url, view]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Synchronize playback and gain with the native video element.
  useEffect(() => {
    const el = video.current;
    if (!el || !active) return;
    el.volume = active.volume;
    if (!playing) {
      el.pause();
      el.currentTime = playerPosition;
      return;
    }
    if (el.paused && el.readyState >= 2)
      void el.play().catch((e) => {
        if (e.name !== "AbortError") {
          setPlaying(false);
          setError(message(e));
        }
      });
  }, [playing, active, playerPosition]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Use the media clock for the playhead and clip boundaries.
  useEffect(() => {
    if (!playing || !active) return;
    const node = video.current;
    if (!node) return;
    let handle: number;
    function tick() {
      if (!node || !active) return;
      if (node.ended || node.currentTime >= active.end) {
        if (active.index === clips.length - 1) {
          node.pause();
          setTime(total);
          setPlaying(false);
        } else setTime(active.until);
        return;
      }
      if (node.readyState >= 2)
        setTime(active.offset + Math.max(0, node.currentTime - active.start));
      handle = requestAnimationFrame(tick);
    }
    handle = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(handle);
  }, [playing, active, clips.length, total]);
  function toggle() {
    if (!active) return;
    if (time >= total) seek(0);
    setPlaying(!playing);
  }
  async function work(label: string, task: () => Promise<void>) {
    if (busy) return;
    setPlaying(false);
    setBusy(label);
    setError("");
    setNotice("");
    try {
      await task();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy("");
    }
  }
  async function commit(
    cut: Cut,
    pos: number,
    mode: "edit" | "undo" | "redo" = "edit",
    previous = data,
  ) {
    if (!previous || saving.current) return;
    if (JSON.stringify(cut) === JSON.stringify(previous.cut)) {
      if (mode !== "edit") setHistory((h) => ({ ...h, [mode]: h[mode].slice(0, -1) }));
      return;
    }
    const focus =
      editor.current?.contains(document.activeElement) || document.activeElement === document.body;
    saving.current = true;
    request.current++;
    let saved: Snapshot;
    try {
      saved = await call<Snapshot>(url, "save", { cut, revision: previous.revision });
    } finally {
      saving.current = false;
    }
    if (
      focus &&
      (document.activeElement === document.body || editor.current?.contains(document.activeElement))
    )
      editor.current?.focus({ preventScroll: true });

    setHistory((h) =>
      mode === "undo"
        ? { undo: h.undo.slice(0, -1), redo: [...h.redo, { cut: previous.cut, time }] }
        : {
            undo: [...h.undo.slice(-199), { cut: previous.cut, time }],
            redo: mode === "redo" ? h.redo.slice(0, -1) : [],
          },
    );
    update(saved);
    setTime(Math.min(pos, layout(cut).total));
  }
  function edit(cut: Cut, pos: number) {
    void work(gt`Saving…`, () => commit(cut, pos));
  }
  function travel(mode: "undo" | "redo") {
    const target = history[mode].at(-1);
    if (target) void work(gt`Saving…`, () => commit(target.cut, target.time, mode));
  }
  const asClip = (a: Asset) => ({
    asset: a.id,
    start: 0,
    end: a.kind === "image" ? 5 : a.duration,
    volume: 1,
  });
  function ingest(files: File[]) {
    if (!files.length) return;
    void work(gt`Preparing footage…`, async () => {
      const added = [];
      for (const file of files) {
        setBusy(gt`Importing ` + file.name);
        added.push(await call<Asset>(url, "import/" + encodeURIComponent(file.name), file));
      }
      const pictures = added.filter((a) => a.kind !== "audio");
      const music = added.filter((a) => a.kind === "audio");
      if (!clips.length && pictures.length)
        await commit({ ...project, clips: pictures.map(asClip) }, 0);
      else await refresh();
      if (music.length)
        setNotice(gt`Audio imported. Select it in Media to add it at the playhead.`);
    });
  }
  async function shareScene() {
    if (!data || !active) return;
    const shared = await call<{ scene: string; image: string; shot: number; sourceTime: number }>(
      url,
      "share",
      { view, time, revision: data.revision },
    );
    const frame = new File(
      [Uint8Array.from(atob(shared.image), (c) => c.charCodeAt(0))],
      "studio-shot-" + shared.shot + ".jpg",
      { type: "image/jpeg" },
    );
    brief(
      `Studio shot ${shared.shot} of ${clips.length} at ${time.toFixed(3)}s. Source ${active.start.toFixed(3)}–${active.end.toFixed(3)}s, frame at ${shared.sourceTime.toFixed(3)}s. Use Studio tools with scene ${shared.scene}. Preserve soundtracks unless asked to change them. If unavailable, read assets.json and timeline.json in ${JSON.stringify(data.path)} and verify clip ${active.index + 1} still matches asset ${active.asset} before editing only timeline.json. Preserve sources. My request: `,
      frame,
    );
  }
  function place(a: Asset) {
    if (a.kind === "audio") {
      const offset = time >= total ? 0 : time;
      edit(
        {
          ...project,
          soundtracks: [
            ...(project.soundtracks ?? []),
            { ...asClip(a), id: randomUUID(), offset, volume: 0.5 },
          ],
        },
        offset,
      );
      setMixOpen(true);
      return;
    }
    const list = project.clips.slice();
    const index = insert && active ? active.index + 1 : list.length;
    list.splice(index, 0, asClip(a));
    edit({ ...project, clips: list }, insert && active ? active.until : total);
  }
  function moveFrame(delta: number) {
    const next = time + delta / 30;
    const cut = clips.find((c) => Math.abs(c.offset - next) < 1e-8);
    seek(cut?.offset ?? next);
  }
  function trimPreview(seconds: number) {
    if (video.current) {
      video.current.pause();
      video.current.currentTime = Math.max(0, seconds);
    }
  }
  const recovery = fault.startsWith("Invalid timeline") ? (
    <Button
      size="sm"
      onClick={() =>
        void work(gt`Restoring…`, async () => {
          await call(url, "restore", {});
          await refresh();
        })
      }
    >{gt`Restore last valid cut`}</Button>
  ) : null;
  function setDefault(id: string) {
    localStorage.setItem("studio:model", id);
    setModel(id);
  }
  if (!data)
    return (
      <div className={styles["st-empty"]}>
        {fault || gt`Opening timeline…`}
        {recovery}
        <button onClick={close}>{gt`Close Studio`}</button>
      </div>
    );
  const locked = !!busy || !!fault;
  return (
    <div
      ref={editor}
      className={styles["st-editor"]}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!locked) ingest(Array.from(e.dataTransfer.files));
      }}
      tabIndex={0}
      onKeyDown={(e) => {
        if (
          settings ||
          exportOpen ||
          mixOpen ||
          locked ||
          (e.target as HTMLElement).closest("input,select,textarea,[contenteditable]")
        )
          return;
        if (e.key === " " && (e.target as HTMLElement).closest("button")) return;
        if (!e.metaKey && !e.ctrlKey && !e.altKey) {
          if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
            e.preventDefault();
            moveFrame(e.key === "ArrowRight" ? 1 : -1);
          }
          if (e.key === "Home" || e.key === "End") {
            e.preventDefault();
            seek(e.key === "Home" ? 0 : total);
          }
          if (active && !e.repeat) {
            const key = e.key.toLowerCase();
            const item = project.clips[active.index]!;
            const at = item.start + time - active.offset;
            const list = project.clips.slice();
            if (key === "s" && at - item.start >= 0.04 && item.end - at >= 0.04) {
              list.splice(active.index, 1, { ...item, end: at }, { ...item, start: at });
              edit({ ...project, clips: list }, active.offset + (at - item.start));
            }
            if (key === "i" && item.end - at >= 0.04) {
              list[active.index] = { ...item, start: at };
              edit({ ...project, clips: list }, active.offset);
            }
            if (key === "o" && at - item.start >= 0.04) {
              list[active.index] = { ...item, end: at };
              edit({ ...project, clips: list }, Math.max(active.offset, time - 1 / 30));
            }
            if (e.key === "Delete" || e.key === "Backspace") {
              e.preventDefault();
              list.splice(active.index, 1);
              edit({ ...project, clips: list }, active.offset);
            }
          }
          if (e.key.toLowerCase() === "k") setPlaying(false);
          if (e.key.toLowerCase() === "l" && !playing) toggle();
        }
        if (e.key === " ") {
          e.preventDefault();
          toggle();
        }
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
          e.preventDefault();
          travel(e.shiftKey ? "redo" : "undo");
        }
        if (e.key === "Escape" && settings) setSettings(false);
      }}
    >
      <div>
        <div className={styles["st-top"]}>
          <ToolButton
            label={hidden ? gt`Show media` : gt`Hide media`}
            aria-pressed={!hidden}
            onClick={() => setHidden(!hidden)}
          >
            <PanelLeft />
          </ToolButton>
          <button
            disabled={!!busy}
            aria-label={gt`Video projects`}
            className={styles.projectTitle}
            onClick={() => {
              setPlaying(false);
              choose();
            }}
          >
            <span>{current.name}</span>
            <ChevronDown />
          </button>
          <i />
          <ToolButton
            disabled={locked || !history.undo.length}
            label={gt`Undo`}
            onClick={() => travel("undo")}
          >
            <Undo2 />
          </ToolButton>
          <ToolButton
            disabled={locked || !history.redo.length}
            label={gt`Redo`}
            onClick={() => travel("redo")}
          >
            <Redo2 />
          </ToolButton>
          <span className={styles["st-grow"]} />
          <ToolButton
            label={gt`Add the current shot and preview frame to your draft`}
            disabled={locked || !active}
            onClick={() => void work(gt`Capturing frame…`, shareScene)}
          >
            <MessageSquarePlus />
            <span className={styles["st-wide"]}>{gt`Ask agent`}</span>
          </ToolButton>
          <ToolButton
            label={gt`Soundtracks`}
            onClick={() => {
              setPlaying(false);
              setMixOpen(true);
            }}
          >
            <Music2 />
            {project.soundtracks?.length || null}
          </ToolButton>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Studio settings`}
            onClick={() => {
              setPlaying(false);
              setSettings(true);
            }}
          >
            <Settings2 />
          </Button>
          <Button
            size="sm"
            disabled={locked || !clips.length || data.output?.stage === "rendering"}
            onClick={() => {
              setPlaying(false);
              setExportOpen(true);
            }}
          >
            <Upload />
            {gt`Export`}
          </Button>
          <ToolButton onClick={close} label={gt`Close Studio`}>
            <X />
          </ToolButton>
        </div>
        {data.output && data.output.id !== dismissedExport && (
          <div className={styles.job}>
            {data.output.stage === "rendering" ? (
              <>
                <span role="status">
                  {gt`Exporting MP4`} {data.output.percent}%
                </span>
                <progress max="100" value={data.output.percent} />
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void work(gt`Stopping export…`, async () => {
                      await call(url, "cancel-export", { id: data.output?.id });
                      await refresh();
                    })
                  }
                >{gt`Cancel export`}</Button>
              </>
            ) : (
              <>
                <div role="status">
                  {data.output.stage === "complete"
                    ? gt`Export complete`
                    : data.output.stage === "cancelled"
                      ? gt`Export cancelled`
                      : gt`Export failed`}
                  <small>{data.output.error || data.output.path}</small>
                </div>
                {data.output.path && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void navigator.clipboard
                        .writeText(data.output?.path ?? "")
                        .catch(() => setError(gt`Could not copy the export path.`))
                    }
                  >{gt`Copy path`}</Button>
                )}
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Dismiss export`}
                  onClick={() => setDismissedExport(data.output?.id ?? "")}
                >
                  <X />
                </Button>
              </>
            )}
          </div>
        )}
        {data.job && (
          <GenerationStatus
            key={data.job.key}
            job={data.job}
            show={() => {
              setGenerate(false);
              setHidden(false);
              requestAnimationFrame(() =>
                document
                  .getElementById(view + "-" + data.job?.key)
                  ?.scrollIntoView({ block: "nearest" }),
              );
            }}
            act={(action) =>
              void work(gt`Updating job…`, async () => {
                await call(url, action, { key: data.job?.key });
                await refresh();
              })
            }
          />
        )}
      </div>
      {(busy || fault || error || notice) && (
        <div className={styles["st-status"]} role={fault || error ? "alert" : "status"}>
          {!busy && !fault && !error && <Check />}
          <span>{error || fault || busy || notice}</span>
          {recovery}
          {!fault && !busy && (
            <ToolButton
              label={gt`Dismiss`}
              onClick={() => {
                setError("");
                setNotice("");
              }}
            >
              <X />
            </ToolButton>
          )}
        </div>
      )}
      <div
        className={styles["st-work"]}
        data-hidden={hidden}
        style={{ "--bin-width": binWidth + "px" } as CSSProperties}
      >
        <div className={styles["st-bin"]} hidden={hidden}>
          <div className={styles["st-tabs"]}>
            <button aria-pressed={!generate} onClick={() => setGenerate(false)}>
              <Folder />
              {gt`Media`}
            </button>
            <button aria-pressed={generate} onClick={() => setGenerate(true)}>
              <Video />
              {gt`Generate`}
            </button>
          </div>
          {generate && !enabled && (
            <div className={styles.enable}>
              <strong>{gt`Generate video`}</strong>
              <small>{gt`Connect the Sume CLI on this Mac. Check the price before approving each video.`}</small>
              <code>sume auth login</code>
              <Button
                size="sm"
                onClick={() => {
                  setEnabled(true);
                  localStorage.setItem("studio:enabled", "yes");
                }}
              >{gt`Enable generation`}</Button>
            </div>
          )}
          {enabled && (
            <div hidden={!generate}>
              <Generate
                key={model}
                url={url}
                model={model}
                job={data.job}
                ratio={project.ratio}
                onModel={setDefault}
                refresh={refresh}
              />
            </div>
          )}
          {!generate && (
            <>
              <input
                hidden
                ref={picker}
                type="file"
                multiple
                accept="video/*,image/jpeg,image/png,image/webp,audio/*,.mkv,.mov,.m4a,.flac,.wav"
                onChange={(e) => {
                  ingest(Array.from(e.target.files ?? []));
                  e.target.value = "";
                }}
              />
              <button
                className={styles["st-import"]}
                disabled={locked}
                onClick={() => picker.current?.click()}
              >
                <Download />
                {gt`Import media`}
              </button>
              <div className={styles["st-count"]}>
                <span>
                  {data.assets.length} {data.assets.length === 1 ? gt`item` : gt`items`}
                </span>
                <select
                  aria-label={gt`Add media placement`}
                  value={insert ? "after" : "end"}
                  onChange={(e) => setInsert(e.target.value === "after")}
                >
                  <option value="end">{gt`Append`}</option>
                  <option value="after">{gt`After shot`}</option>
                </select>
              </div>
              {data.assets.map((a) => (
                <button
                  key={a.id}
                  id={view + "-" + a.id}
                  className={styles["st-item"]}
                  disabled={locked}
                  aria-label={
                    (a.kind === "audio"
                      ? gt`Add soundtrack `
                      : insert
                        ? gt`Insert after shot `
                        : gt`Append `) + a.name
                  }
                  onClick={() => place(a)}
                >
                  {a.kind === "audio" ? (
                    <div className={styles.audioArt}>
                      <Music2 />
                      <small>{timecode(a.duration).slice(3, 8)}</small>
                    </div>
                  ) : (
                    <div style={{ backgroundImage: `url(${url}media/${a.id}/strip.jpg)` }}>
                      <small>
                        {a.kind === "image" ? gt`Still` : timecode(a.duration).slice(3, 8)}
                      </small>
                    </div>
                  )}
                  <span>
                    {a.name}
                    <small>{a.kind === "audio" ? gt`Audio` : a.width + " × " + a.height}</small>
                  </span>
                  <Plus />
                </button>
              ))}
              {!data.assets.length && (
                <p>{gt`Drop videos, stills or audio here. Studio keeps a copy in your project.`}</p>
              )}
            </>
          )}
        </div>
        {!hidden && (
          <Resize
            side="media"
            label={gt`Resize media bin`}
            width={binWidth}
            change={changeBinWidth}
            collapse={() => setHidden(true)}
          />
        )}
        <div className={styles["st-view"]}>
          <div ref={screen} className={styles["st-screen"]}>
            {active ? (
              <video
                key={active.runStart + src}
                ref={video}
                src={src}
                muted={mute}
                playsInline
                style={{
                  aspectRatio: project.ratio.replace(":", "/"),
                  width: `min(100cqw, ${(frames[project.ratio][0] / frames[project.ratio][1]) * 100}cqh)`,
                }}
                onLoadedMetadata={(e) => {
                  e.currentTarget.currentTime = playerPosition;
                }}
                onCanPlay={(e) => {
                  if (playing && e.currentTarget.paused)
                    void e.currentTarget.play().catch(() => setPlaying(false));
                }}
                onClick={toggle}
                onError={() => {
                  setPlaying(false);
                  setError(gt`Could not open the preview. Check the Studio companion.`);
                }}
              />
            ) : (
              <div className={styles["st-empty"]}>
                <Film />
                <strong>
                  {data.assets.length ? gt`Choose a clip from Media` : gt`Start a new cut`}
                </strong>
                <button
                  onClick={() => {
                    setHidden(false);
                    setGenerate(true);
                  }}
                >
                  <Video />
                  {enabled ? gt`Generate a video` : gt`Set up video generation`}
                </button>
              </div>
            )}
          </div>
          <div className={styles["st-transport"]}>
            <code>
              {timecode(time)} <span>/ {timecode(total)}</span>
            </code>
            <div>
              <ToolButton
                label={gt`Previous cut`}
                disabled={!active}
                onClick={() =>
                  seek(
                    active && time - active.offset > 0.1
                      ? active.offset
                      : (clips[(active?.index ?? 0) - 1]?.offset ?? 0),
                  )
                }
              >
                <SkipBack />
              </ToolButton>
              <ToolButton
                label={gt`Previous output frame`}
                disabled={!active}
                onClick={() => moveFrame(-1)}
              >
                <StepBack />
              </ToolButton>
              <ToolButton
                label={playing ? gt`Pause` : gt`Play`}
                disabled={!active}
                onClick={toggle}
              >
                {playing ? <Pause /> : <Play fill="currentColor" />}
              </ToolButton>
              <ToolButton
                label={gt`Next output frame`}
                disabled={!active}
                onClick={() => moveFrame(1)}
              >
                <StepForward />
              </ToolButton>
              <ToolButton
                label={gt`Next cut`}
                disabled={!active}
                onClick={() => seek(active?.until ?? 0)}
              >
                <SkipForward />
              </ToolButton>
            </div>
            <div>
              <ToolButton
                aria-pressed={mute}
                label={gt`Mute preview`}
                onClick={() => setMute(!mute)}
              >
                {mute ? <VolumeX /> : <Volume2 />}
              </ToolButton>
              <ToolButton
                label={gt`Full screen`}
                disabled={!active}
                onClick={() =>
                  void screen.current?.requestFullscreen().catch((e) => setError(message(e)))
                }
              >
                <Maximize2 />
              </ToolButton>
              <select
                aria-label={gt`Canvas ratio`}
                disabled={locked}
                value={project.ratio}
                onChange={(e) => {
                  const ratio = e.target.value;
                  if (validRatio(ratio)) edit({ ...project, ratio }, time);
                }}
              >
                {Object.keys(frames).map((v) => (
                  <option key={v}>{v}</option>
                ))}
              </select>
            </div>
          </div>
        </div>
      </div>
      <Timeline
        state={data}
        url={url}
        time={time}
        seek={seek}
        preview={trimPreview}
        edit={(list, pos) => edit({ ...project, clips: list }, pos)}
        disabled={locked}
      />
      {project.soundtracks?.map((track) => (
        <AudioPreview
          key={track.id}
          track={track}
          time={time}
          playing={playing}
          mute={mute}
          fail={setError}
          url={url}
        />
      ))}
      {mixOpen && (
        <Mixer
          state={data}
          save={(soundtracks) => edit({ ...project, soundtracks }, time)}
          close={() => setMixOpen(false)}
        />
      )}
      {exportOpen && (
        <ExportDialog
          title={current.name}
          folder={data.path}
          ratio={project.ratio}
          close={() => setExportOpen(false)}
          submit={(value) => {
            setExportOpen(false);
            void work(gt`Starting export…`, async () => {
              await call(url, "export-start", { revision: data.revision, settings: value });
              await refresh();
            });
          }}
        />
      )}
      {settings && (
        <dialog
          ref={(element) => {
            if (element && !element.open) element.showModal();
          }}
          aria-modal="true"
          onCancel={() => setSettings(false)}
          aria-label={gt`Studio settings`}
          className={styles["st-settings"]}
        >
          <div className={styles["st-row"]}>
            <strong>{gt`Studio settings`}</strong>
            <ToolButton label={gt`Close settings`} onClick={() => setSettings(false)}>
              <X />
            </ToolButton>
          </div>
          <label className={styles["st-row"]}>
            {gt`Video generation`}
            <Switch
              size="sm"
              aria-label={gt`Video generation`}
              checked={enabled}
              onCheckedChange={(checked) => {
                setEnabled(checked);
                setGenerate(false);
                localStorage.setItem("studio:enabled", checked ? "yes" : "no");
              }}
            />
          </label>
          <small>
            {gt`Use the Sume CLI signed in on this Mac. Each generation needs your approval after a price check. Switching this off leaves submitted jobs running.`}
          </small>
          {enabled && <ModelPicker id={model} onChange={setDefault} />}
          <strong>{gt`Keyboard shortcuts`}</strong>
          <small>{gt`Space plays or pauses. Use the arrow keys for one output frame, Home or End to jump, S to split, I and O to trim, Delete to remove, and Cmd/Ctrl Z to undo. Add Shift to redo.`}</small>
          <strong>{gt`Project folder`}</strong>
          <small>{data.path}</small>
          <small>
            {gt`Use Video projects to change folders. Imported media stays local. Export settings apply to the rendered MP4.`}
          </small>
          <Button size="sm" onClick={() => setSettings(false)}>
            {gt`Done`}
          </Button>
        </dialog>
      )}
    </div>
  );
}
