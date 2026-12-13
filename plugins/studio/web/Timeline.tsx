import styles from "./studio.module.css";
import { resourceUrl } from "@t3/sdk";
import { ToolButton } from "@t3/sdk/ui";
import { useRef, useEffect, useState, type PointerEvent } from "react";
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
  seek: (time: number) => void;
  preview: (time: number) => void;
  edit: (clips: Clip[], time: number) => void;
  disabled: boolean;
};
export function Timeline({ state, url, time, seek, edit, disabled, preview }: Props) {
  const track = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const [trim, setTrim] = useState<{ index: number; field: "start" | "end"; value: number }>();
  const { clips, total } = layout(state.cut);
  const list = state.cut.clips;
  const image = (asset: string, at: number | "wave") =>
    `url(${resourceUrl(url, "timeline-image/" + asset + "/" + at)})`;
  const fraction = total ? time / total : 0;
  // Keep the playhead inside the scrolled timeline during playback and zoom.
  useEffect(() => {
    const node = track.current;
    if (!node || zoom === 1) return;
    const x = fraction * (node.scrollWidth - 30);
    if (x < node.scrollLeft || x > node.scrollLeft + node.clientWidth - 30)
      node.scrollLeft = Math.max(0, x - node.clientWidth * 0.35);
  }, [fraction, zoom]);

  const current = clips.find((c) => time < c.until) ?? clips.at(-1);
  const index = current?.index ?? -1;
  const asset = state.assets.find((a) => a.id === current?.asset);
  const splitAt = current ? roundTime(current.start + time - current.offset) : 0;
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
        ? time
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
    if (field) seek(time);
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
      seek(time);
    };
    if (!field) update(e.clientX);
  }
  return (
    <>
      <fieldset className={styles["st-tools"]} disabled={disabled}>
        <ToolButton
          label="Split at playhead"
          disabled={!current || splitAt - current.start < 0.04 || current.end - splitAt < 0.04}
          onClick={() => {
            const c = list[index]!;
            replace(
              [
                { ...c, end: splitAt },
                { ...c, start: splitAt },
              ],
              time + 0.001,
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
          <div className={styles["st-ruler"]}>
            {Array.from({ length: zoom * 6 }, (_, i) => (
              <span key={i}>
                {timecode((total * i) / (zoom * 6)).slice(total >= 3600 ? 0 : 3, -3)}
              </span>
            ))}
          </div>
          <div className={styles["st-lane"]}>
            {clips.map((c) => {
              const a = state.assets.find((item) => item.id === c.asset)!;
              const selected = index === c.index;
              const start =
                trim?.index === c.index && trim.field === "start" ? trim.value : c.start;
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
                      image(a.id, Math.floor((c.start + c.end) * 500)),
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
                        maskImage: image(a.id, "wave"),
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
          {total > 0 &&
            state.cut.soundtracks?.map((t) =>
              t.offset >= total ? null : (
                <div
                  key={t.id}
                  className={styles.musicBar}
                  style={{
                    left: (t.offset / total) * 100 + "%",
                    width: (Math.min(total - t.offset, t.end - t.start) / total) * 100 + "%",
                    backgroundImage: image(t.asset, "wave"),
                    opacity: t.volume === 0 ? 0.25 : 1,
                  }}
                />
              ),
            )}
          {!!total && (
            <div className={styles["st-head"]} style={{ left: (time / total) * 100 + "%" }} />
          )}
        </div>
      </div>
      <fieldset className={styles["st-inspector"]} disabled={!current || disabled}>
        {current && (
          <select
            aria-label="Jump to shot"
            value={index}
            onChange={(e) => seek(clips[+e.target.value]!.offset)}
          >
            {clips.map((c) => (
              <option key={c.index} value={c.index}>
                Shot {c.index + 1} / {clips.length} · {timecode(c.offset)} ·{" "}
                {state.assets.find((a) => a.id === c.asset)?.name}
              </option>
            ))}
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
}
