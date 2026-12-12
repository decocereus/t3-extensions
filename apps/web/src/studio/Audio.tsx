import { useRef, useEffect } from "react";
import { useGT } from "gt-react";
import { Button } from "../components/ui/button";
import { ToolButton } from "./ToolButton";
import { Trash2 } from "lucide-react";
import { roundTime, type Snapshot, type Soundtrack } from "./model";
import styles from "./studio.module.css";

export function AudioPreview({
  track,
  url,
  time,
  playing,
  mute,
  fail,
}: {
  track: Soundtrack;
  url: string;
  time: number;
  playing: boolean;
  mute: boolean;
  fail: (s: string) => void;
}) {
  const node = useRef<HTMLAudioElement>(null);
  const gt = useGT();
  const position = time - track.offset + track.start;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Follow the video clock across clip changes and seeks. Correct drift without seeking on each frame.
  useEffect(() => {
    const el = node.current;
    if (!el) return;
    el.volume = track.volume;
    if (!playing || position < track.start || position >= track.end) {
      el.pause();
      return;
    }
    if (el.readyState < 1) return;
    if (el.paused || Math.abs(el.currentTime - position) > 0.15) el.currentTime = position;
    if (el.paused)
      void el.play().catch((e) => {
        if (e.name !== "AbortError") fail(gt`Soundtrack playback failed.`);
      });
  }, [track, playing, position, fail, gt]);
  return (
    <audio
      ref={node}
      muted={mute}
      preload="auto"
      src={url + "media/" + track.asset + "/preview.mp4"}
    />
  );
}
export function Mixer({
  state,
  close,
  save,
}: {
  state: Snapshot;
  close: () => void;
  save: (list: Soundtrack[]) => void;
}) {
  const gt = useGT();
  const list = state.cut.soundtracks ?? [];
  return (
    <dialog
      ref={(el) => {
        if (el && !el.open) el.showModal();
      }}
      onCancel={close}
      className={styles["st-settings"]}
      aria-label={gt`Soundtracks`}
    >
      <strong>{gt`Soundtracks`}</strong>
      <small>{gt`Import audio in Media, then click the file to place it at the playhead. Tracks stay at their timeline position when shots move. Audio ends with the picture.`}</small>
      {list.map((track, i) => {
        const a = state.assets.find((item) => item.id === track.asset)!;
        return (
          <div className={styles.audioCard} key={state.revision + track.id}>
            <div className={styles["st-row"]}>
              <span>{a.name}</span>
              <ToolButton
                label={gt`Remove soundtrack`}
                onClick={() => save(list.filter((_, j) => j !== i))}
              >
                <Trash2 />
              </ToolButton>
            </div>
            <div className={styles["st-row"]}>
              {(["offset", "start", "end", "volume"] as const).map((field) => {
                const multiplier = field === "volume" ? 100 : 1;
                const label = {
                  offset: gt`At (s)`,
                  start: gt`In (s)`,
                  end: gt`Out (s)`,
                  volume: gt`Gain (%)`,
                }[field];
                return (
                  <label key={field}>
                    {label}
                    <input
                      type="number"
                      min={0}
                      max={field === "volume" ? 100 : field === "offset" ? undefined : a.duration}
                      step={field === "volume" ? 1 : 0.01}
                      defaultValue={roundTime(track[field] * multiplier)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") e.currentTarget.blur();
                      }}
                      onBlur={(e) => {
                        const value = e.currentTarget.valueAsNumber / multiplier;
                        e.currentTarget.value = String(roundTime(track[field] * multiplier));
                        if (Number.isFinite(value) && value !== track[field])
                          save(
                            list.map((item, j) => (i === j ? { ...item, [field]: value } : item)),
                          );
                      }}
                    />
                  </label>
                );
              })}
            </div>
          </div>
        );
      })}
      <Button size="sm" onClick={close}>{gt`Done`}</Button>
    </dialog>
  );
}
