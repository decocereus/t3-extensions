export interface Asset {
  kind?: "video" | "image" | "audio";
  id: string;
  name: string;
  duration: number;
  width: number;
  height: number;
  audio: boolean;
}

export interface Clip {
  asset: string;
  start: number;
  end: number;
  volume: number;
}

export const frames = { "16:9": [1920, 1080], "9:16": [1080, 1920], "1:1": [1080, 1080] } as const;
export type Ratio = keyof typeof frames;
export interface Soundtrack extends Clip {
  id: string;
  offset: number;
}
export interface OutputSettings {
  name: string;
  size: 720 | 1080;
  fps: "24000/1001" | "24" | "25" | "30" | "60";
  quality: "high" | "balanced" | "small";
  sound: boolean;
}
export interface Cut {
  soundtracks?: Soundtrack[];
  ratio: Ratio;
  clips: Clip[];
}
export interface Snapshot {
  path: string;
  assets: Asset[];
  cut: Cut;
  revision: string;
  job: {
    key: string;
    name: string;
    model?: string;
    startedAt?: number;
    usd?: number;
    spec?: unknown;
    finishedAt?: number;
    status:
      | "submitting"
      | "waiting"
      | "preparing"
      | "complete"
      | "interrupted"
      | "archived"
      | "cancelled";
    id?: string;
    error?: string;
  } | null;
  output?: {
    id: string;
    stage: "rendering" | "failed" | "complete" | "cancelled";
    percent: number;
    path?: string;
    error?: string;
  } | null;
  transport?: { id: string; action: "play" | "pause" | "seek"; seconds?: number; revision: string };
}
export const models = [
  {
    id: "seedance-2.5",
    name: "Seedance 2.5",
    min: 4,
    max: 30,
    images: 2,
    sizes: ["480p", "720p", "1080p"],
  },
  { id: "wan-3.0", name: "Wan 3.0", min: 2, max: 30, images: 1, sizes: ["480p", "720p", "1080p"] },
  {
    id: "kling-3",
    name: "Kling 3 Pro",
    min: 3,
    max: 15,
    images: 2,
    sizes: ["720p", "1080p", "4K"],
  },
  { id: "veo-3.1-fast", name: "Veo 3.1 Fast", min: 4, max: 8, images: 0, sizes: ["720p", "1080p"] },
  { id: "veo-3.1", name: "Veo 3.1", min: 4, max: 8, images: 0, sizes: ["720p", "1080p"] },
];
export function validRatio(value: string): value is Ratio {
  return Object.hasOwn(frames, value);
}
export function validate(cut: Cut, assets: Asset[], minimumSeconds = 0.03999) {
  if (!cut || !validRatio(cut.ratio) || !Array.isArray(cut.clips) || cut.clips.length > 200)
    throw Error("Expected a frame ratio and up to 200 clips.");
  const byId = new Map(assets.map((item) => [item.id, item]));
  for (const [i, c] of cut.clips.entries()) {
    const a = byId.get(c?.asset);
    if (
      !a ||
      a.kind === "audio" ||
      ![c.start, c.end, c.volume].every(Number.isFinite) ||
      c.start < 0 ||
      c.end > a.duration ||
      c.end - c.start < minimumSeconds ||
      c.volume < 0 ||
      c.volume > 1
    )
      throw Error(
        `Clip ${i + 1} needs a valid asset, at least 0.04s within its duration, and volume 0–1.`,
      );
  }
  if (cut.soundtracks !== undefined) {
    if (!Array.isArray(cut.soundtracks) || cut.soundtracks.length > 16)
      throw Error("Use up to 16 audio clips.");
    const ids = new Set<string>();
    for (const track of cut.soundtracks) {
      if (!track || typeof track.id !== "string" || !track.id || ids.has(track.id))
        throw Error("Each soundtrack needs a unique ID.");
      ids.add(track.id);
      const asset = byId.get(track?.asset);
      if (
        !asset?.audio ||
        ![track.offset, track.start, track.end, track.volume].every(Number.isFinite) ||
        track.offset < 0 ||
        track.start < 0 ||
        track.end > asset.duration ||
        track.end - track.start < minimumSeconds ||
        track.volume < 0 ||
        track.volume > 1
      )
        throw Error("Check audio source, start, end and volume.");
    }
  }
  return cut;
}
export function layout(cut: Cut) {
  let total = 0;
  let runStart = 0;
  const clips = cut.clips.map((c, index) => {
    const previous = cut.clips[index - 1];
    if (!previous || previous.asset !== c.asset || previous.end !== c.start) runStart = index;
    const offset = total;
    total += c.end - c.start;
    return { ...c, index, offset, until: total, runStart };
  });
  return { clips, total };
}
export const roundTime = (seconds: number) => Math.round(seconds * 1000) / 1000;
export function timecode(seconds: number) {
  const count = Math.max(0, Math.round(seconds * 30));
  return [
    Math.floor(count / 108000),
    Math.floor(count / 1800) % 60,
    Math.floor(count / 30) % 60,
    count % 30,
  ]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

export function isGenerating(job: Snapshot["job"]) {
  return job?.status === "waiting" || job?.status === "submitting" || job?.status === "preparing";
}
