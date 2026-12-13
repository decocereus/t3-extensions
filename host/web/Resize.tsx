import { useState } from "react";
import styles from "./host.module.css";

const MIN = 370;
const MAX = 3000;

export function usePanelWidth(storageKey: string, fallback: number) {
  const [size, resize] = useState(() => Number(localStorage.getItem(storageKey)) || fallback);
  return [
    size,
    (n: number) => {
      resize(n);
      localStorage.setItem(storageKey, String(n));
    },
  ] as const;
}

export function Resize({
  label,
  width,
  change,
  collapse,
}: {
  label: string;
  width: number;
  change: (size: number) => void;
  collapse: () => void;
}) {
  function set(value: number) {
    change(Math.round(Math.min(MAX, Math.max(MIN, value))));
  }
  return (
    <div
      tabIndex={0}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={MIN}
      aria-valuemax={MAX}
      className={styles.resize}
      onDoubleClick={collapse}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          e.stopPropagation();
          set(width + (e.key === "ArrowRight" ? -20 : 20));
        } else if (e.key === "Enter") {
          e.preventDefault();
          collapse();
        }
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        const grip = e.currentTarget;
        const box = grip.parentElement!;
        const initial = box.getBoundingClientRect().width;
        const start = e.clientX;
        const limit = Math.max(MIN, box.parentElement!.clientWidth - 260);
        grip.setPointerCapture(e.pointerId);
        grip.onpointermove = (event) => set(Math.min(limit, initial - (event.clientX - start)));
        grip.onlostpointercapture = () => {
          grip.onpointermove = null;
          grip.onlostpointercapture = null;
        };
      }}
    />
  );
}
