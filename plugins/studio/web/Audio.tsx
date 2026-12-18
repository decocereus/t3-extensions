import { useRef, useEffect, useEffectEvent } from "react";
import { resourceUrl } from "@t3/sdk";
import { Button, ToolButton } from "@t3/sdk/ui";
import { Trash2 } from "lucide-react";
import { roundTime, type Snapshot, type Soundtrack } from "../shared/model";
import styles from "./studio.module.css";

function syncAudioElement(
  el: HTMLAudioElement | null,
  track: Soundtrack,
  now: number,
  isPlaying: boolean,
  fail: (s: string) => void,
) {
  if (!el) return;
  el.volume = track.volume;
  const position = now - track.offset + track.start;
  if (!isPlaying || position < track.start || position >= track.end) {
    if (!el.paused) el.pause();
    return;
  }
  if (el.readyState < 1) return;
  if (el.paused || Math.abs(el.currentTime - position) > 0.15) el.currentTime = position;
  if (el.paused)
    void el.play().catch((e) => {
      if (e.name !== "AbortError") fail("Soundtrack playback failed.");
    });
}

export function AudioPreview({
  track,
  url,
  time,
  subscribe,
  playing,
  mute,
  fail,
}: {
  track: Soundtrack;
  url: string;
  time: number;
  subscribe: (listener: (t: number) => void) => () => void;
  playing: boolean;
  mute: boolean;
  fail: (s: string) => void;
}) {
  const node = useRef<HTMLAudioElement>(null);
  const onTick = useEffectEvent((now: number) => {
    syncAudioElement(node.current, track, now, true, fail);
  });
  // Sync on discrete state changes (seek, play/pause, clip/track edit).
  useEffect(() => {
    syncAudioElement(node.current, track, time, playing, fail);
  }, [track, playing, time, fail]);
  // Follow the live video clock during playback without triggering React re-renders.
  useEffect(() => {
    if (!playing) return;
    return subscribe(onTick);
  }, [playing, subscribe]);
  return (
    <audio
      ref={node}
      muted={mute}
      preload="auto"
      src={resourceUrl(url, "media/" + track.asset + "/preview.mp4")}
      onPlay={(e) => {
        if (!playing) e.currentTarget.pause();
      }}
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
  const list = state.cut.soundtracks ?? [];
  return (
    <dialog
      ref={(el) => {
        if (el && !el.open) el.showModal();
      }}
      onCancel={close}
      className={styles["st-settings"]}
      aria-label="Soundtracks"
    >
      <strong>Soundtracks</strong>
      <small>
        Import audio in Media, then click the file to place it at the playhead. Tracks stay at their
        timeline position when shots move. Audio ends with the picture.
      </small>
      {list.map((track, i) => {
        const a = state.assets.find((item) => item.id === track.asset)!;
        return (
          <div className={styles.audioCard} key={state.revision + track.id}>
            <div className={styles["st-row"]}>
              <span>{a.name}</span>
              <ToolButton
                label="Remove soundtrack"
                onClick={() => save(list.filter((_, j) => j !== i))}
              >
                <Trash2 />
              </ToolButton>
            </div>
            <div className={styles["st-row"]}>
              {(["offset", "start", "end", "volume"] as const).map((field) => {
                const multiplier = field === "volume" ? 100 : 1;
                const label = {
                  offset: "At (s)",
                  start: "In (s)",
                  end: "Out (s)",
                  volume: "Gain (%)",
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
      <Button size="sm" onClick={close}>
        Done
      </Button>
    </dialog>
  );
}
