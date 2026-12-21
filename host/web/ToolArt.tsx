import { Blocks, StickyNote } from "lucide-react";
import styles from "./toolArt.module.css";

export type ToolKind = "notes" | "generic";

export function toolKind(viewId: string): ToolKind {
  if (viewId === "notes.main") return "notes";
  return "generic";
}

export function ToolGlyph({ viewId, size }: { viewId: string; size?: number | undefined }) {
  const kind = toolKind(viewId);
  if (kind === "notes") {
    return size === undefined ? (
      <StickyNote aria-hidden="true" />
    ) : (
      <StickyNote aria-hidden="true" size={size} />
    );
  }
  return size === undefined ? (
    <Blocks aria-hidden="true" />
  ) : (
    <Blocks aria-hidden="true" size={size} />
  );
}

function NotesDiagram() {
  return (
    <>
      <path d="M0 15H270" stroke="currentColor" strokeWidth={0.8} opacity={0.2} />
      <rect x={16} y={9} width={38} height={3.5} rx={1.75} fill="currentColor" opacity={0.44} />
      <rect x={218} y={8} width={36} height={5} rx={2.5} fill="var(--art-ink)" opacity={0.8} />
      <rect x={16} y={24} width={238} height={52} rx={5} fill="currentColor" opacity={0.14} />
      <rect x={28} y={34} width={144} height={4.5} rx={2.25} fill="currentColor" opacity={0.62} />
      <rect x={28} y={45} width={196} height={3.5} rx={1.75} fill="currentColor" opacity={0.34} />
      <rect x={28} y={55} width={162} height={3.5} rx={1.75} fill="currentColor" opacity={0.28} />
      <rect x={28} y={65} width={92} height={3.5} rx={1.75} fill="currentColor" opacity={0.22} />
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
        {kind === "notes" && <NotesDiagram />}
        {kind === "generic" && <GenericDiagram />}
      </svg>
    </div>
  );
}
