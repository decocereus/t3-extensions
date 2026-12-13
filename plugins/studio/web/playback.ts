export type TransportCommand = {
  id: string;
  action: "play" | "pause" | "seek";
  seconds?: number | undefined;
  revision: string;
};

export type PlaybackDecision = {
  playing: boolean;
  time?: number | undefined;
};

/** Resolves a Studio transport command without allowing playback to start while hidden. */
export function resolveTransportCommand(
  command: TransportCommand,
  { visible, time, total }: { visible: boolean; time: number; total: number },
): PlaybackDecision {
  if (command.action === "seek" && command.seconds !== undefined) {
    return { playing: false, time: command.seconds };
  }
  if (command.action === "play") {
    if (!visible) return { playing: false };
    return time >= total ? { playing: true, time: 0 } : { playing: true };
  }
  return { playing: false };
}

/** Resolves a user play/pause toggle without allowing playback to start while hidden. */
export function resolveTogglePlayback({
  visible,
  playing,
  hasActiveClip,
  time,
  total,
}: {
  visible: boolean;
  playing: boolean;
  hasActiveClip: boolean;
  time: number;
  total: number;
}): { playing: boolean; seekToZero: boolean } {
  if (!hasActiveClip || !visible) return { playing: false, seekToZero: false };
  if (playing) return { playing: false, seekToZero: false };
  return { playing: true, seekToZero: time >= total };
}
