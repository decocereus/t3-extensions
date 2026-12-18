import { useEffect, useState, useRef } from "react";
import { Link2, Scissors, FileVideo, ArrowUpRight, FolderOpen, X } from "lucide-react";
import { Button } from "@t3/sdk/ui";
import { call, message, pauseMedia, resourceUrl } from "@t3/sdk";
import type { ToolProps } from "@t3/sdk/react";
import styles from "./clips.module.css";

type Clip = { name: string; start: number; duration: number };
type Batch = { id: string; created: number; clips: Clip[] };
type State = {
  folder: string;
  job: { id: string; stage: string; count: number; completed: number } | null;
  batches: Batch[];
};

export default function Clips({ url, available, visible = true, openTool }: ToolProps) {
  const [source, setSource] = useState("");
  const [file, setFile] = useState<File>();
  const [start, setStart] = useState(0);
  const [length, setLength] = useState(15);
  const [count, setCount] = useState(3);
  const [state, setState] = useState<State>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [added, setAdded] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);
  // Pause clip previews when Clips is hidden; never auto-resume on return.
  useEffect(() => {
    if (visible) return;
    pauseMedia(section.current);
  }, [visible]);
  // Follow running clips after the user switches tools or reopens the panel.
  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    async function refresh() {
      if (stopped || document.hidden) return;
      try {
        const next = await call<State>(url, "state");
        if (!stopped) {
          setState(next);
          if ((next.job || busy) && !document.hidden) timer = window.setTimeout(refresh, 750);
        }
      } catch (e) {
        if (!stopped) setError(message(e));
      }
    }
    const onVisibility = () => {
      if (document.hidden) clearTimeout(timer);
      else void refresh();
    };
    document.addEventListener("visibilitychange", onVisibility);
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [url, busy]);
  const locked = busy || !!state?.job;
  const ready = !locked && (!!source.trim() || !!file);
  function selectSource(value: string, local?: File) {
    if (locked) return;
    setError("");
    setFile(local);
    setSource(value);
  }
  // The sandbox blocks native form submission, so this repeats its validation step.
  async function submit() {
    const inputs = form.current?.querySelectorAll("input") ?? [];
    if (!ready || Array.from(inputs).some((input) => !input.reportValidity())) return;
    setBusy(true);
    setError("");
    try {
      const params = { start, length, count };
      if (file) await call(url, "upload/" + encodeURIComponent(JSON.stringify(params)), file);
      else await call(url, "url", { ...params, url: source.trim() });
      setSource("");
      setFile(undefined);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  async function add(batch: string, name: string, video: string) {
    setError("");
    setBusy(true);
    try {
      await call(url, "to-studio/" + batch + "/" + encodeURIComponent(name), {});
      setAdded(video);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      ref={section}
      className={styles.clips}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        const file = e.dataTransfer.files[0];
        selectSource(
          file
            ? ""
            : e.dataTransfer
                .getData("text/uri-list")
                .split("\n")
                .find((v) => !v.startsWith("#"))
                ?.trim() || e.dataTransfer.getData("text/plain"),
          file,
        );
      }}
    >
      <div
        ref={form}
        role="form"
        aria-label="Make clips"
        className={styles.form}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
          if (!(e.target instanceof HTMLInputElement)) return;
          e.preventDefault();
          void submit();
        }}
      >
        <h2>
          <Scissors />
          Make clips
        </h2>
        <p>
          Split a video into consecutive MP4 clips. Drop a file or paste a direct HTTPS video link.
          Up to 512 MiB.
        </p>
        <div className={styles.source}>
          {file ? (
            <>
              <FileVideo />
              <span>{file.name}</span>
              <Button
                size="icon-sm"
                variant="ghost"
                disabled={locked}
                aria-label="Remove file"
                onClick={() => selectSource("")}
              >
                <X />
              </Button>
            </>
          ) : (
            <>
              <Link2 />
              <input
                aria-label="Video link"
                value={source}
                required
                disabled={locked}
                placeholder="https://example.com/video.mp4"
                onChange={(e) => selectSource(e.target.value)}
              />
              <Button
                size="sm"
                variant="outline"
                disabled={locked}
                onClick={() => picker.current?.click()}
              >
                <FolderOpen />
                Choose file
              </Button>
              <input
                hidden
                type="file"
                accept="video/*"
                ref={picker}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) selectSource("", f);
                  e.target.value = "";
                }}
              />
            </>
          )}
        </div>
        <div className={styles.fields}>
          <label>
            Start (s)
            <input
              type="number"
              min={0}
              step=".1"
              required
              disabled={locked}
              value={start}
              onChange={(e) => setStart(+e.target.value)}
            />
          </label>
          <label>
            Length (s)
            <input
              type="number"
              min={1}
              max={60}
              step=".1"
              required
              disabled={locked}
              value={length}
              onChange={(e) => setLength(+e.target.value)}
            />
          </label>
          <label>
            Clips
            <input
              type="number"
              min={1}
              max={6}
              required
              disabled={locked}
              value={count}
              onChange={(e) => setCount(+e.target.value)}
            />
          </label>
          <Button disabled={!ready} onClick={() => void submit()}>
            <Scissors />
            Make clips
          </Button>
        </div>
        {state?.job && (
          <div className={styles.status}>
            <span role="status">
              {state.job.stage} · {state.job.completed}/{state.job.count}
            </span>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void call(url, "cancel/" + state.job!.id, {}).catch((e) => setError(message(e)))
              }
            >
              Cancel
            </Button>
          </div>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
      {state && (
        <div>
          <h3>Saved clips</h3>
          <small>{state.folder}</small>
          {!state.batches.length && (
            <p>Your clips will appear here. The original timeline stays unchanged.</p>
          )}
          {state.batches.map((batch, batchIndex) => (
            <article key={batch.id}>
              <time>{new Date(batch.created).toLocaleString()}</time>
              <div className={styles.grid}>
                {batch.clips.map((c) => {
                  const video = resourceUrl(
                    url,
                    "video/" + batch.id + "/" + encodeURIComponent(c.name),
                  );
                  return (
                    <div key={video}>
                      <video
                        controls
                        preload={batchIndex === 0 ? "metadata" : "none"}
                        playsInline
                        src={video}
                        onPlay={(e) => {
                          if (!visible) e.currentTarget.pause();
                        }}
                      />
                      <div className={styles.caption}>
                        <strong>{c.name}</strong>
                        <span>
                          {c.start.toFixed(1)} – {(c.start + c.duration).toFixed(1)} s
                        </span>
                      </div>
                      {available.includes("studio") &&
                        (added === video ? (
                          <Button size="sm" variant="outline" onClick={() => openTool("studio")}>
                            Open Studio
                            <ArrowUpRight />
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={locked}
                            onClick={() => void add(batch.id, c.name, video)}
                          >
                            Add to Studio media
                          </Button>
                        ))}
                    </div>
                  );
                })}
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
