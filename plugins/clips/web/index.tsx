import { useEffect, useState, useRef } from "react";
import { useGT } from "gt-react";
import { Link2, Scissors, FileVideo, ArrowUpRight, FolderOpen, X } from "lucide-react";
import { Button } from "~/components/ui/button";
import { call, message } from "~/extensions/host/api";
import type { ToolProps } from "~/extensions/host/Workspace";
import styles from "./clips.module.css";

type Clip = { name: string; start: number; duration: number };
type Batch = { id: string; created: number; clips: Clip[] };
type State = {
  folder: string;
  job: { id: string; stage: string; count: number; completed: number } | null;
  batches: Batch[];
};

export default function Clips({ url, available, openTool }: ToolProps) {
  const gt = useGT();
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Follow running clips after the user switches tools or reopens the panel.
  useEffect(() => {
    let stopped = false;
    let timer: number;
    async function refresh() {
      try {
        const next = await call<State>(url, "state");
        if (!stopped) {
          setState(next);
          if (next.job || busy) timer = window.setTimeout(refresh, 750);
        }
      } catch (e) {
        if (!stopped) setError(message(e));
      }
    }
    void refresh();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [url, busy]);
  const locked = busy || !!state?.job;
  function selectSource(value: string, local?: File) {
    if (locked) return;
    setError("");
    setFile(local);
    setSource(value);
  }
  async function submit() {
    if (locked) return;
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
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <h2>
          <Scissors />
          {gt`Make clips`}
        </h2>
        <p>{gt`Split a video into consecutive MP4 clips. Drop a file or paste a direct HTTPS video link. Up to 512 MiB.`}</p>
        <div className={styles.source}>
          {file ? (
            <>
              <FileVideo />
              <span>{file.name}</span>
              <Button
                size="icon-sm"
                variant="ghost"
                disabled={locked}
                aria-label={gt`Remove file`}
                onClick={() => selectSource("")}
              >
                <X />
              </Button>
            </>
          ) : (
            <>
              <Link2 />
              <input
                aria-label={gt`Video link`}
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
                {gt`Choose file`}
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
            {gt`Start (s)`}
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
            {gt`Length (s)`}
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
            {gt`Clips`}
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
          <Button type="submit" disabled={locked || (!source.trim() && !file)}>
            <Scissors />
            {gt`Make clips`}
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
            >{gt`Cancel`}</Button>
          </div>
        )}
        {error && <p role="alert">{error}</p>}
      </form>
      {state && (
        <div>
          <h3>{gt`Saved clips`}</h3>
          <small>{state.folder}</small>
          {!state.batches.length && (
            <p>{gt`Your clips will appear here. The original timeline stays unchanged.`}</p>
          )}
          {state.batches.map((batch) => (
            <article key={batch.id}>
              <time>{new Date(batch.created).toLocaleString()}</time>
              <div className={styles.grid}>
                {batch.clips.map((c) => {
                  const video = url + "video/" + batch.id + "/" + encodeURIComponent(c.name);
                  return (
                    <div key={video}>
                      <video controls preload="metadata" playsInline src={video} />
                      <div className={styles.caption}>
                        <strong>{c.name}</strong>
                        <span>
                          {c.start.toFixed(1)} – {(c.start + c.duration).toFixed(1)} s
                        </span>
                      </div>
                      {available.includes("studio") &&
                        (added === video ? (
                          <Button size="sm" variant="outline" onClick={() => openTool("studio")}>
                            {gt`Open Studio`}
                            <ArrowUpRight />
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={locked}
                            onClick={() => void add(batch.id, c.name, video)}
                          >{gt`Add to Studio media`}</Button>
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
