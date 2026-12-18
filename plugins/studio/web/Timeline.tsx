import styles from "./studio.module.css";
import { resourceUrl } from "@t3/sdk";
import { ToolButton } from "@t3/sdk/ui";
import {
  memo,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
} from "react";
import {
  Scan,
  Copy,
  Scissors,
  Trash2,
  Minus,
  Plus,
  ChevronLeft,
  ChevronRight,
  Volume2,
} from "lucide-react";
import { layout, roundTime, timecode, type Clip, type Snapshot } from "../shared/model";

type Props = {
  state: Snapshot;
  url: string;
  time: number;
  liveTime: () => number;
  subscribe: (listener: (t: number) => void) => () => void;
  seek: (time: number) => void;
  preview: (time: number) => void;
  edit: (clips: Clip[], time: number) => void;
  disabled: boolean;
};
const timelineImageUrl = (url: string, asset: string, at: number | "wave") =>
  `url(${resourceUrl(url, "timeline-image/" + asset + "/" + at)})`;

function positionPlayhead(
  head: HTMLDivElement | null,
  trackNode: HTMLDivElement | null,
  metrics: { lineWidth: number; scrollWidth: number; clientWidth: number },
  seconds: number,
  zoom: number,
  total: number,
) {
  if (total <= 0) return;
  const fraction = Math.max(0, Math.min(1, seconds / total));
  if (head) head.style.transform = `translate3d(${fraction * metrics.lineWidth}px, 0, 0)`;
  if (trackNode && zoom > 1 && metrics.scrollWidth > 30) {
    const x = fraction * (metrics.scrollWidth - 30);
    if (x < trackNode.scrollLeft || x > trackNode.scrollLeft + metrics.clientWidth - 30)
      trackNode.scrollLeft = Math.max(0, x - metrics.clientWidth * 0.35);
  }
}

export const Timeline = memo(function Timeline({
  state,
  url,
  time,
  liveTime,
  subscribe,
  seek,
  edit,
  disabled,
  preview,
}: Props) {
  const track = useRef<HTMLDivElement>(null);
  const lineRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const metrics = useRef({ lineWidth: 0, scrollWidth: 0, clientWidth: 0 });
  const [zoom, setZoom] = useState(1);
  const [trim, setTrim] = useState<{ index: number; field: "start" | "end"; value: number }>();
  const { clips, total } = useMemo(() => layout(state.cut), [state.cut]);
  const assetMap = useMemo(() => new Map(state.assets.map((a) => [a.id, a])), [state.assets]);
  const list = state.cut.clips;

  // Measure track and line widths only on resize/zoom, avoiding per-frame layout reads.
  useEffect(() => {
    const trackNode = track.current;
    const lineNode = lineRef.current;
    if (!trackNode || !lineNode) return;
    const measure = () => {
      metrics.current = {
        lineWidth: lineNode.clientWidth,
        scrollWidth: trackNode.scrollWidth,
        clientWidth: trackNode.clientWidth,
      };
      if (headRef.current && total > 0) {
        const fraction = Math.max(0, Math.min(1, liveTime() / total));
        headRef.current.style.transform = `translate3d(${fraction * metrics.current.lineWidth}px, 0, 0)`;
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(trackNode);
    observer.observe(lineNode);
    return () => observer.disconnect();
  }, [total, liveTime]);

  const onTick = useEffectEvent((now: number) => {
    positionPlayhead(headRef.current, track.current, metrics.current, now, zoom, total);
  });

  // Keep the playhead synced on discrete time/zoom updates.
  useEffect(() => {
    positionPlayhead(headRef.current, track.current, metrics.current, time, zoom, total);
  }, [time, zoom, total]);

  // GPU-composited playhead movement during playback without React re-renders.
  useEffect(() => {
    return subscribe(onTick);
  }, [subscribe]);

  const current = clips.find((c) => time < c.until) ?? clips.at(-1);
  const index = current?.index ?? -1;
  const asset = current ? assetMap.get(current.asset) : undefined;
  const splitAt = current ? roundTime(current.start + liveTime() - current.offset) : 0;
  function replace(items: Clip[], pos = current?.offset ?? 0) {
    edit([...list.slice(0, index), ...items, ...list.slice(index + 1)], pos);
  }
  function change(field: keyof Omit<Clip, "asset">, value: number) {
    const item = list[index];
    if (!item || !asset || !current || !Number.isFinite(value)) return;
    const v =
      field === "start"
        ? Math.max(0, Math.min(value, item.end - 0.04))
        : field === "end"
          ? Math.max(item.start + 0.04, Math.min(value, asset.duration))
          : Math.min(1, Math.max(0, value));
    if (Math.abs(item[field] - v) < 1e-7) return;
    replace(
      [{ ...item, [field]: v }],
      field === "volume"
        ? liveTime()
        : field === "end"
          ? current.offset + v - item.start - 0.04
          : current.offset,
    );
  }
  function move(delta: number) {
    const next = list.slice();
    const dest = index + delta;
    next.splice(dest, 0, ...next.splice(index, 1));
    edit(next, layout({ ...state.cut, clips: next }).clips[dest]!.offset);
  }
  function drag(e: PointerEvent<HTMLDivElement>) {
    if (!total || disabled) return;
    const line = e.currentTarget,
      box = line.getBoundingClientRect();
    const field = (e.target as HTMLElement).dataset.trim;
    line.focus({ preventScroll: true });
    line.setPointerCapture(e.pointerId);
    const initialTime = liveTime();
    if (field) seek(initialTime);
    let value: number | undefined;
    const update = (x: number) => {
      if (current && asset && (field === "start" || field === "end")) {
        const proposed = roundTime(current[field] + ((x - e.clientX) * total) / box.width);
        value =
          field === "start"
            ? Math.max(0, Math.min(proposed, current.end - 0.04))
            : Math.min(asset.duration, Math.max(proposed, current.start + 0.04));
        setTrim({ field, index, value });
        preview(field === "end" ? Math.max(0, value - 0.00001) : value);
      } else seek(Math.max(0, Math.min(total, ((x - box.left) / box.width) * total)));
    };
    const done = () => {
      line.onpointermove = line.onpointerup = line.onpointercancel = null;
      setTrim(undefined);
    };
    line.onpointermove = (event) => update(event.clientX);
    line.onpointerup = () => {
      if (value !== undefined && (field === "start" || field === "end")) change(field, value);
      done();
    };
    line.onpointercancel = () => {
      done();
      seek(initialTime);
    };
    if (!field) update(e.clientX);
  }

  const ruler = useMemo(
    () => (
      <div className={styles["st-ruler"]}>
        {Array.from({ length: zoom * 6 }, (_, i) => (
          <span key={i}>{timecode((total * i) / (zoom * 6)).slice(total >= 3600 ? 0 : 3, -3)}</span>
        ))}
      </div>
    ),
    [zoom, total],
  );

  const lane = useMemo(
    () => (
      <div className={styles["st-lane"]}>
        {clips.map((c) => {
          const a = assetMap.get(c.asset)!;
          const selected = index === c.index;
          const start = trim?.index === c.index && trim.field === "start" ? trim.value : c.start;
          const end = trim?.index === c.index && trim.field === "end" ? trim.value : c.end;
          return (
            <div
              key={c.index}
              className={styles["st-clip"]}
              data-selected={selected}
              style={{
                left: (100 * (c.offset + start - c.start)) / total + "%",
                width: (100 * (end - start)) / total + "%",
                backgroundImage: [
                  timelineImageUrl(url, a.id, Math.floor((c.start + c.end) * 500)),
                  `url(${resourceUrl(url, "media/" + a.id + "/strip.jpg")})`,
                ].join(),
                backgroundSize: "cover,800% 100%",
                backgroundPosition: "center, left",
              }}
            >
              {a.audio && (
                <div
                  className={styles.wave}
                  style={{
                    maskImage: timelineImageUrl(url, a.id, "wave"),
                    maskSize: (100 * a.duration) / (end - start) + "% 100%",
                    maskPosition:
                      (a.duration <= end - start
                        ? 0
                        : (start / (a.duration - (end - start))) * 100) + "% center",
                    transform: `scaleY(${c.volume})`,
                  }}
                />
              )}
              <span>
                {trim?.index === c.index ? timecode(trim.value) : c.index + 1 + " · " + a.name}
              </span>
              {selected && (
                <>
                  <b data-trim="start" />
                  <b data-trim="end" />
                </>
              )}
            </div>
          );
        })}
        {!clips.length && "Add a clip from Media to start editing"}
      </div>
    ),
    [clips, assetMap, index, trim, total, url],
  );

  const soundtrackBars = useMemo(
    () =>
      total > 0
        ? state.cut.soundtracks?.map((t) =>
            t.offset >= total ? null : (
              <div
                key={t.id}
                className={styles.musicBar}
                style={{
                  left: (t.offset / total) * 100 + "%",
                  width: (Math.min(total - t.offset, t.end - t.start) / total) * 100 + "%",
                  backgroundImage: timelineImageUrl(url, t.asset, "wave"),
                  opacity: t.volume === 0 ? 0.25 : 1,
                }}
              />
            ),
          )
        : null,
    [state.cut.soundtracks, total, url],
  );

  const shotOptions = useMemo(
    () =>
      clips.map((c) => (
        <option key={c.index} value={c.index}>
          Shot {c.index + 1} / {clips.length} · {timecode(c.offset)} · {assetMap.get(c.asset)?.name}
        </option>
      )),
    [clips, assetMap],
  );

  return (
    <>
      <fieldset className={styles["st-tools"]} disabled={disabled}>
        <ToolButton
          label="Split at playhead"
          disabled={!current || splitAt - current.start < 0.04 || current.end - splitAt < 0.04}
          onClick={() => {
            const c = list[index]!;
            const now = liveTime();
            const cutPoint = roundTime(c.start + now - current!.offset);
            replace(
              [
                { ...c, end: cutPoint },
                { ...c, start: cutPoint },
              ],
              now + 0.001,
            );
          }}
        >
          <Scissors />
        </ToolButton>
        <ToolButton
          label="Duplicate clip"
          disabled={!current}
          onClick={() => replace([list[index]!, list[index]!], current!.until)}
        >
          <Copy />
        </ToolButton>
        <ToolButton label="Remove clip" disabled={!current} onClick={() => replace([])}>
          <Trash2 />
        </ToolButton>
        <i />
        <ToolButton label="Move earlier" disabled={index < 1} onClick={() => move(-1)}>
          <ChevronLeft />
        </ToolButton>
        <ToolButton
          label="Move later"
          disabled={index < 0 || index >= list.length - 1}
          onClick={() => move(1)}
        >
          <ChevronRight />
        </ToolButton>
        <span className={styles["st-grow"]} />
        <ToolButton label="Fit timeline" disabled={zoom === 1} onClick={() => setZoom(1)}>
          <Scan />
        </ToolButton>
        <ToolButton label="Zoom out" disabled={zoom <= 1} onClick={() => setZoom(zoom - 1)}>
          <Minus />
        </ToolButton>
        <input
          type="range"
          aria-label="Zoom"
          min={1}
          max={12}
          value={zoom}
          onChange={(e) => setZoom(+e.target.value)}
        />
        <ToolButton label="Zoom in" disabled={zoom >= 12} onClick={() => setZoom(zoom + 1)}>
          <Plus />
        </ToolButton>
      </fieldset>
      <div ref={track} className={styles["st-track"]}>
        <div
          ref={lineRef}
          role="slider"
          aria-label="Timeline playhead"
          tabIndex={0}
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={time}
          className={styles["st-line"]}
          style={{ width: zoom * 100 + "%" }}
          onPointerDown={drag}
        >
          {ruler}
          {lane}
          {soundtrackBars}
          {!!total && <div ref={headRef} className={styles["st-head"]} />}
        </div>
      </div>
      <fieldset className={styles["st-inspector"]} disabled={!current || disabled}>
        {current && (
          <select
            aria-label="Jump to shot"
            value={index}
            onChange={(e) => seek(clips[+e.target.value]!.offset)}
          >
            {shotOptions}
          </select>
        )}
        {(["start", "end"] as const).map((field) => (
          <label key={field}>
            <span className={styles["st-wide"]}>Source </span>
            {field === "start" ? "In" : "Out"}{" "}
            <input
              type="number"
              aria-label={field === "start" ? "Source in seconds" : "Source out seconds"}
              step=".001"
              min="0"
              max={asset?.duration}
              key={state.revision + index + field}
              defaultValue={roundTime(current?.[field] ?? 0)}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
              }}
              onBlur={(e) => {
                const value = e.target.valueAsNumber;
                e.target.value = String(roundTime(current?.[field] ?? 0));
                if (value !== roundTime(current?.[field] ?? 0)) change(field, value);
              }}
            />{" "}
            s
          </label>
        ))}
        <i />
        <Volume2 />
        <span className={styles["st-wide"]}>Clip volume</span>
        <input
          disabled={!asset?.audio}
          aria-label="Clip volume"
          type="range"
          min={0}
          max={100}
          key={state.revision + index}
          defaultValue={(current?.volume ?? 1) * 100}
          onPointerUp={(e) => change("volume", +e.currentTarget.value / 100)}
          onKeyUp={(e) => {
            if (
              [
                "Home",
                "End",
                "PageUp",
                "PageDown",
                "ArrowLeft",
                "ArrowDown",
                "ArrowRight",
                "ArrowUp",
              ].includes(e.key)
            )
              change("volume", +e.currentTarget.value / 100);
          }}
        />
        <span>{asset?.audio ? Math.round((current?.volume ?? 1) * 100) + "%" : "Silent"}</span>
      </fieldset>
    </>
  );
});
