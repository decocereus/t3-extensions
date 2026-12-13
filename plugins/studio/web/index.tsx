import { useEffect, useEffectEvent, useMemo, useRef, useState, type CSSProperties } from "react";
import { call, message, pauseMedia, resourceUrl } from "@t3/sdk";
import type { ToolProps } from "@t3/sdk/react";
import { Button, Resize, Switch, ToolButton, usePanelWidth } from "@t3/sdk/ui";
import {
  Music2,
  PanelLeft,
  StepForward,
  StepBack,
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
import { AudioPreview, Mixer } from "./Audio";
import { ExportDialog } from "./ExportDialog";
import { Generate, ModelPicker } from "./Generate";
import { GenerationStatus } from "./GenerationStatus";
import { Timeline } from "./Timeline";
import { resolveTogglePlayback, resolveTransportCommand } from "./playback";
import styles from "./studio.module.css";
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
} from "../shared/model";

type Moment = { cut: Cut; time: number };
const emptyCut: Cut = { ratio: "16:9", clips: [] };
export default function Studio({
  url,
  view,
  storage,
  visible = true,
  close,
  brief,
  copy,
  notify,
  current,
}: ToolProps) {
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
  const [hidden, setBinHidden] = useState(() => storage.get("studio:mediaHidden") === "true");
  const [binWidth, changeBinWidth] = usePanelWidth(storage, "studio:mediaWidth", 235);
  function setHidden(value: boolean) {
    setBinHidden(value);
    storage.set("studio:mediaHidden", String(value));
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
  const visibleRef = useRef(visible);
  const activePlaying = playing && visible;
  const [mute, setMute] = useState(false);
  const [settings, setSettings] = useState(false);
  const [enabled, setEnabled] = useState(() => storage.get("studio:enabled") === "yes");
  const [model, setModel] = useState(() => storage.get("studio:model") || models[0]!.id);
  const [generate, setGenerate] = useState(false);
  const [fault, setFault] = useState("");
  const video = useRef<HTMLVideoElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const request = useRef(0);
  const project = data?.cut ?? emptyCut;
  // The playback effects below follow the active clip, so it keeps its identity between renders.
  const { clips, total } = useMemo(() => layout(project), [project]);
  const active = clips.find((c) => time < c.until) ?? clips.at(-1);
  const src = active ? resourceUrl(url, "media/" + active.asset + "/preview.mp4") : "";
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
        notify("success", "Video ready in Studio: " + s.job.name);
      }
      if (old && old.revision !== s.revision) {
        setHistory((h) => ({ undo: [...h.undo.slice(-199), { cut: old.cut, time }], redo: [] }));
        setPlaying(false);
        setTime(Math.min(time, layout(s.cut).total));
        setNotice("Timeline updated from disk. Undo to restore the previous cut.");
      }
      const command = s.transport;
      if (command && command.id !== handled.current && command.revision === s.revision) {
        handled.current = command.id;
        const next = resolveTransportCommand(command, {
          visible: visibleRef.current,
          time,
          total,
        });
        if (next.time !== undefined) setTime(next.time);
        setPlaying(next.playing);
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
  // Read timeline changes made on disk by the agent.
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
  // Pause playback when the host or window hides Studio; never auto-resume on return.
  useEffect(() => {
    visibleRef.current = visible;
    if (visible) return;
    setPlaying(false);
    pauseMedia(editor.current);
    video.current?.pause();
  }, [visible]);
  // Synchronize playback and gain with the native video element.
  useEffect(() => {
    const el = video.current;
    if (!el || !active) return;
    el.volume = active.volume;
    if (!activePlaying) {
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
  }, [activePlaying, active, playerPosition]);
  // Use the media clock for the playhead and clip boundaries.
  useEffect(() => {
    if (!activePlaying || !active) return;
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
  }, [activePlaying, active, clips.length, total]);
  function toggle() {
    const next = resolveTogglePlayback({
      visible: visible && visibleRef.current,
      playing: activePlaying,
      hasActiveClip: !!active,
      time,
      total,
    });
    if (next.seekToZero) seek(0);
    setPlaying(next.playing);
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
    void work("Saving…", () => commit(cut, pos));
  }
  function travel(mode: "undo" | "redo") {
    const target = history[mode].at(-1);
    if (target) void work("Saving…", () => commit(target.cut, target.time, mode));
  }
  const asClip = (a: Asset) => ({
    asset: a.id,
    start: 0,
    end: a.kind === "image" ? 5 : a.duration,
    volume: 1,
  });
  function ingest(files: File[]) {
    if (!files.length) return;
    void work("Preparing footage…", async () => {
      const added = [];
      for (const file of files) {
        setBusy("Importing " + file.name);
        added.push(await call<Asset>(url, "import/" + encodeURIComponent(file.name), file));
      }
      const pictures = added.filter((a) => a.kind !== "audio");
      const music = added.filter((a) => a.kind === "audio");
      if (!clips.length && pictures.length)
        await commit({ ...project, clips: pictures.map(asClip) }, 0);
      else await refresh();
      if (music.length) setNotice("Audio imported. Select it in Media to add it at the playhead.");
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
    await brief(
      `Studio shot ${shared.shot} of ${clips.length} at ${time.toFixed(3)}s. Source ${active.start.toFixed(3)}–${active.end.toFixed(3)}s, frame at ${shared.sourceTime.toFixed(3)}s. Use Studio tools with scene ${shared.scene}. Preserve soundtracks unless asked to change them. My request: `,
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
            { ...asClip(a), id: crypto.randomUUID(), offset, volume: 0.5 },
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
        void work("Restoring…", async () => {
          await call(url, "restore", {});
          await refresh();
        })
      }
    >
      Restore last valid cut
    </Button>
  ) : null;
  function setDefault(id: string) {
    storage.set("studio:model", id);
    setModel(id);
  }
  if (!data)
    return (
      <div className={styles["st-empty"]}>
        {fault || "Opening timeline…"}
        {recovery}
        <button onClick={close}>Close Studio</button>
      </div>
    );
  const locked = !!busy || !!fault;
  return (
    <div
      ref={editor}
      className={styles.studio + " " + styles["st-editor"]}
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
          if (e.key.toLowerCase() === "l" && !activePlaying) toggle();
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
            label={hidden ? "Show media" : "Hide media"}
            aria-pressed={!hidden}
            onClick={() => setHidden(!hidden)}
          >
            <PanelLeft />
          </ToolButton>
          <i />
          <ToolButton
            disabled={locked || !history.undo.length}
            label="Undo"
            onClick={() => travel("undo")}
          >
            <Undo2 />
          </ToolButton>
          <ToolButton
            disabled={locked || !history.redo.length}
            label="Redo"
            onClick={() => travel("redo")}
          >
            <Redo2 />
          </ToolButton>
          <span className={styles["st-grow"]} />
          <ToolButton
            label="Add the current shot and preview frame to your draft"
            disabled={locked || !active}
            onClick={() => void work("Capturing frame…", shareScene)}
          >
            <MessageSquarePlus />
            <span className={styles["st-wide"]}>Ask agent</span>
          </ToolButton>
          <ToolButton
            label="Soundtracks"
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
            aria-label="Studio settings"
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
            Export
          </Button>
        </div>
        {data.output && data.output.id !== dismissedExport && (
          <div className={styles.job}>
            {data.output.stage === "rendering" ? (
              <>
                <span role="status">Exporting MP4 {data.output.percent}%</span>
                <progress max="100" value={data.output.percent} />
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    void work("Stopping export…", async () => {
                      await call(url, "cancel-export", { id: data.output?.id });
                      await refresh();
                    })
                  }
                >
                  Cancel export
                </Button>
              </>
            ) : (
              <>
                <div role="status">
                  {data.output.stage === "complete"
                    ? "Export complete"
                    : data.output.stage === "cancelled"
                      ? "Export cancelled"
                      : "Export failed"}
                  <small>{data.output.error || data.output.path}</small>
                </div>
                {data.output.path && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() =>
                      void copy(data.output?.path ?? "").catch(() =>
                        setError("Could not copy the export path."),
                      )
                    }
                  >
                    Copy path
                  </Button>
                )}
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Dismiss export"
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
              void work("Updating job…", async () => {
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
              label="Dismiss"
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
              Media
            </button>
            <button aria-pressed={generate} onClick={() => setGenerate(true)}>
              <Video />
              Generate
            </button>
          </div>
          {generate && !enabled && (
            <div className={styles.enable}>
              <strong>Generate video</strong>
              <small>
                Connect the Sume CLI on this Mac. Check the price before approving each video.
              </small>
              <code>sume auth login</code>
              <Button
                size="sm"
                onClick={() => {
                  setEnabled(true);
                  storage.set("studio:enabled", "yes");
                }}
              >
                Enable generation
              </Button>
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
                Import media
              </button>
              <div className={styles["st-count"]}>
                <span>
                  {data.assets.length} {data.assets.length === 1 ? "item" : "items"}
                </span>
                <select
                  aria-label="Add media placement"
                  value={insert ? "after" : "end"}
                  onChange={(e) => setInsert(e.target.value === "after")}
                >
                  <option value="end">Append</option>
                  <option value="after">After shot</option>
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
                      ? "Add soundtrack "
                      : insert
                        ? "Insert after shot "
                        : "Append ") + a.name
                  }
                  onClick={() => place(a)}
                >
                  {a.kind === "audio" ? (
                    <div className={styles.audioArt}>
                      <Music2 />
                      <small>{timecode(a.duration).slice(3, 8)}</small>
                    </div>
                  ) : (
                    <div
                      style={{
                        backgroundImage: `url(${resourceUrl(url, "media/" + a.id + "/strip.jpg")})`,
                      }}
                    >
                      <small>
                        {a.kind === "image" ? "Still" : timecode(a.duration).slice(3, 8)}
                      </small>
                    </div>
                  )}
                  <span>
                    {a.name}
                    <small>{a.kind === "audio" ? "Audio" : a.width + " × " + a.height}</small>
                  </span>
                  <Plus />
                </button>
              ))}
              {!data.assets.length && (
                <p>Drop videos, stills or audio here. Studio keeps a copy in your project.</p>
              )}
            </>
          )}
        </div>
        {!hidden && (
          <Resize
            label="Resize media bin"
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
                  if (activePlaying && e.currentTarget.paused)
                    void e.currentTarget.play().catch(() => setPlaying(false));
                }}
                onPlay={(e) => {
                  if (!visible || !visibleRef.current) {
                    e.currentTarget.pause();
                    setPlaying(false);
                  }
                }}
                onClick={toggle}
                onError={() => {
                  setPlaying(false);
                  setError("Could not open the preview. Check the Studio companion.");
                }}
              />
            ) : (
              <div className={styles["st-empty"]}>
                <Film />
                <strong>
                  {data.assets.length ? "Choose a clip from Media" : "Start a new cut"}
                </strong>
                <button
                  onClick={() => {
                    setHidden(false);
                    setGenerate(true);
                  }}
                >
                  <Video />
                  {enabled ? "Generate a video" : "Set up video generation"}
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
                label="Previous cut"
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
                label="Previous output frame"
                disabled={!active}
                onClick={() => moveFrame(-1)}
              >
                <StepBack />
              </ToolButton>
              <ToolButton
                label={activePlaying ? "Pause" : "Play"}
                disabled={!active}
                onClick={toggle}
              >
                {activePlaying ? <Pause /> : <Play fill="currentColor" />}
              </ToolButton>
              <ToolButton label="Next output frame" disabled={!active} onClick={() => moveFrame(1)}>
                <StepForward />
              </ToolButton>
              <ToolButton
                label="Next cut"
                disabled={!active}
                onClick={() => seek(active?.until ?? 0)}
              >
                <SkipForward />
              </ToolButton>
            </div>
            <div>
              <ToolButton aria-pressed={mute} label="Mute preview" onClick={() => setMute(!mute)}>
                {mute ? <VolumeX /> : <Volume2 />}
              </ToolButton>
              <ToolButton
                label="Full screen"
                disabled={!active}
                onClick={() =>
                  void screen.current?.requestFullscreen().catch((e) => setError(message(e)))
                }
              >
                <Maximize2 />
              </ToolButton>
              <select
                aria-label="Canvas ratio"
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
          playing={activePlaying}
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
            void work("Starting export…", async () => {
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
          aria-label="Studio settings"
          className={styles["st-settings"]}
        >
          <div className={styles["st-row"]}>
            <strong>Studio settings</strong>
            <ToolButton label="Close settings" onClick={() => setSettings(false)}>
              <X />
            </ToolButton>
          </div>
          <label className={styles["st-row"]}>
            Video generation
            <Switch
              size="sm"
              aria-label="Video generation"
              checked={enabled}
              onCheckedChange={(checked) => {
                setEnabled(checked);
                setGenerate(false);
                storage.set("studio:enabled", checked ? "yes" : "no");
              }}
            />
          </label>
          <small>
            Use the Sume CLI signed in on this Mac. Each generation needs your approval after a
            price check. Switching this off leaves submitted jobs running.
          </small>
          {enabled && <ModelPicker id={model} onChange={setDefault} />}
          <strong>Keyboard shortcuts</strong>
          <small>
            Space plays or pauses. Use the arrow keys for one output frame, Home or End to jump, S
            to split, I and O to trim, Delete to remove, and Cmd/Ctrl Z to undo. Add Shift to redo.
          </small>
          <strong>Project folder</strong>
          <small>{data.path}</small>
          <small>
            Use Video projects to change folders. Imported media stays local. Export settings apply
            to the rendered MP4.
          </small>
          <Button size="sm" onClick={() => setSettings(false)}>
            Done
          </Button>
        </dialog>
      )}
    </div>
  );
}
