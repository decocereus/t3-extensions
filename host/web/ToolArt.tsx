import { Blocks, Clapperboard, Scissors } from "lucide-react";
import styles from "./toolArt.module.css";

export type ToolKind = "studio" | "clips" | "generic";

type WaveBar = {
  x: number;
  y: number;
  height: number;
};

const round = (value: number) => Math.round(value * 100) / 100;

function waveLevel(index: number): number {
  const envelope =
    0.56 + 0.28 * Math.cos(index * 0.078 - 0.72) + 0.14 * Math.sin(index * 0.23 - 0.35);
  const detail =
    0.62 + 0.24 * Math.sin(index * 1.43 + 0.2) + 0.14 * Math.cos(index * 2.57 - 0.8);
  return Math.max(0.08, Math.min(0.94, envelope * detail));
}

function buildWaveBars(
  startX: number,
  count: number,
  centerY: number,
  amplitude: number,
  step: number,
): WaveBar[] {
  const bars: WaveBar[] = [];
  for (let index = 0; index < count; index += 1) {
    const height = round(waveLevel(index) * amplitude);
    bars.push({
      x: round(startX + index * step),
      y: round(centerY - height / 2),
      height,
    });
  }
  return bars;
}

function buildRulerPath(): string {
  const segments: string[] = [];
  for (let index = 0; index < 48; index += 1) {
    const x = index * 6;
    segments.push(`M${x} 10V${index % 5 === 0 ? 16 : 13}`);
  }
  return segments.join("");
}

function buildThumbnailsPath(): string {
  const segments: string[] = [];
  for (let index = 0; index < 5; index += 1) {
    segments.push(`M${55 + index * 19} 45l9-15 4 7 3-4 10 12Z`);
  }
  return segments.join("");
}

const RULER_PATH = buildRulerPath();
const STUDIO_THUMBNAILS_PATH = buildThumbnailsPath();
const STUDIO_WAVE_BARS = [
  ...buildWaveBars(17, 81, 60.5, 16, 2.18),
  ...buildWaveBars(202, 33, 60.5, 16, 2.18),
];
const CLIPS_WAVE_BARS = buildWaveBars(-2, 101, 45, 46, 2.75);

export function toolKind(viewId: string): ToolKind {
  if (viewId === "studio.main") return "studio";
  if (viewId === "clips.main") return "clips";
  return "generic";
}

export function ToolGlyph({ viewId, size }: { viewId: string; size?: number | undefined }) {
  const kind = toolKind(viewId);
  if (kind === "studio") {
    return size === undefined ? (
      <Clapperboard aria-hidden="true" />
    ) : (
      <Clapperboard aria-hidden="true" size={size} />
    );
  }
  if (kind === "clips") {
    return size === undefined ? (
      <Scissors aria-hidden="true" />
    ) : (
      <Scissors aria-hidden="true" size={size} />
    );
  }
  return size === undefined ? (
    <Blocks aria-hidden="true" />
  ) : (
    <Blocks aria-hidden="true" size={size} />
  );
}

function StudioDiagram() {
  return (
    <>
      <path d={RULER_PATH} stroke="currentColor" strokeWidth={0.8} opacity={0.34} />
      <rect x={-12} y={23} width={62} height={24} rx={4} fill="currentColor" opacity={0.17} />
      <rect x={53} y={23} width={100} height={24} rx={4} fill="currentColor" opacity={0.87} />
      <rect x={156} y={23} width={78} height={24} rx={4} fill="currentColor" opacity={0.36} />
      <rect x={237} y={23} width={45} height={24} rx={4} fill="currentColor" opacity={0.16} />
      <path d={STUDIO_THUMBNAILS_PATH} fill="var(--art-surface)" opacity={0.48} />
      <rect x={12} y={51} width={182} height={19} rx={4} fill="currentColor" opacity={0.14} />
      <rect x={197} y={51} width={98} height={19} rx={4} fill="currentColor" opacity={0.13} />
      <g fill="currentColor" opacity={0.85}>
        {STUDIO_WAVE_BARS.map((bar) => (
          <rect
            key={bar.x}
            x={bar.x}
            y={bar.y}
            width={1.4}
            height={bar.height}
            rx={0.545}
          />
        ))}
      </g>
      <path d="M118 13V80" stroke="var(--art-ink)" strokeWidth={1.5} />
      <path d="M113 7h10v7l-5 5-5-5Z" fill="var(--art-ink)" />
    </>
  );
}

function ClipsDiagram() {
  return (
    <>
      <path d={RULER_PATH} stroke="currentColor" strokeWidth={0.8} opacity={0.34} />
      <g fill="currentColor" opacity={0.85}>
        {CLIPS_WAVE_BARS.map((bar) => (
          <rect
            key={bar.x}
            x={bar.x}
            y={bar.y}
            width={1.76}
            height={bar.height}
            rx={0.6875}
          />
        ))}
      </g>
      <rect x={81} y={19} width={111} height={53} rx={3} fill="currentColor" opacity={0.19} />
      <rect x={78} y={19} width={6} height={53} rx={2} fill="currentColor" />
      <path d="M81 40V50" stroke="var(--art-surface)" strokeWidth={1.6} />
      <rect x={189} y={19} width={6} height={53} rx={2} fill="currentColor" />
      <path d="M192 40V50" stroke="var(--art-surface)" strokeWidth={1.6} />
      <path d="M82 19H192M82 72H192" stroke="currentColor" strokeWidth={1.4} />
      <path
        d="M147 16V82"
        stroke="var(--art-ink)"
        strokeWidth={1.25}
        strokeDasharray="3 2"
      />
      <circle cx={147} cy={27} r={10} fill="var(--art-ink)" />
      <g stroke="var(--art-surface)" strokeWidth={1.25} fill="none">
        <circle cx={144} cy={24} r={2} />
        <circle cx={144} cy={30} r={2} />
        <path d="m145 25 7 7m-7-3 7-7" />
      </g>
    </>
  );
}

function GenericDiagram() {
  return (
    <>
      <path d="M0 15H270" stroke="currentColor" strokeWidth={0.8} opacity={0.2} />
      <rect x={10} y={9.5} width={22} height={3} rx={1.5} fill="currentColor" opacity={0.32} />
      <rect x={56} y={9.5} width={34} height={3} rx={1.5} fill="currentColor" opacity={0.44} />
      <rect x={96} y={9.5} width={24} height={3} rx={1.5} fill="currentColor" opacity={0.22} />

      <rect x={-8} y={23} width={56} height={50} rx={4} fill="currentColor" opacity={0.13} />
      <rect x={4} y={31} width={32} height={5} rx={2.5} fill="currentColor" opacity={0.58} />
      <rect x={4} y={41} width={26} height={4} rx={2} fill="currentColor" opacity={0.26} />
      <rect x={4} y={50} width={30} height={4} rx={2} fill="currentColor" opacity={0.2} />

      <rect x={56} y={23} width={136} height={28} rx={4} fill="currentColor" opacity={0.19} />
      <rect x={63} y={29} width={42} height={16} rx={3} fill="currentColor" opacity={0.82} />
      <rect x={71} y={34} width={9} height={6} rx={1.5} fill="var(--art-surface)" opacity={0.62} />
      <rect x={83} y={34} width={14} height={6} rx={1.5} fill="var(--art-surface)" opacity={0.36} />
      <rect x={113} y={32} width={56} height={4.5} rx={2.25} fill="currentColor" opacity={0.48} />
      <rect x={113} y={40} width={38} height={3.5} rx={1.75} fill="currentColor" opacity={0.26} />
      <rect x={182} y={29} width={3} height={16} rx={1.5} fill="var(--art-ink)" opacity={0.85} />

      <rect x={56} y={55} width={65} height={18} rx={4} fill="currentColor" opacity={0.14} />
      <rect x={63} y={62} width={34} height={4} rx={2} fill="currentColor" opacity={0.34} />
      <rect x={127} y={55} width={65} height={18} rx={4} fill="currentColor" opacity={0.28} />
      <rect x={134} y={62} width={28} height={4} rx={2} fill="currentColor" opacity={0.55} />

      <rect x={200} y={23} width={78} height={50} rx={4} fill="currentColor" opacity={0.14} />
      <rect x={208} y={30} width={50} height={16} rx={3} fill="currentColor" opacity={0.26} />
      <rect x={208} y={51} width={50} height={15} rx={3} fill="currentColor" opacity={0.18} />
    </>
  );
}

export function ToolArt({ viewId }: { viewId: string }) {
  const kind = toolKind(viewId);
  return (
    <div className={styles.art} data-kind={kind} aria-hidden="true">
      <svg
        className={styles.diagram}
        viewBox="0 0 270 88"
        preserveAspectRatio="xMidYMid slice"
        aria-hidden="true"
      >
        {kind === "studio" && <StudioDiagram />}
        {kind === "clips" && <ClipsDiagram />}
        {kind === "generic" && <GenericDiagram />}
      </svg>
    </div>
  );
}
