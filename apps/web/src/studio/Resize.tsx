import { useState } from "react";
import styles from "./studio.module.css";

export function useStudioWidth(storageKey: string, fallback: number) {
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
  side,
  collapse,
}: {
  label: string;
  width: number;
  change: (size: number) => void;
  side: "media" | "editor";
  collapse: () => void;
}) {
  const min = side === "editor" ? 370 : 160;
  const max = side === "editor" ? 3000 : 520;
  const direction = side === "editor" ? -1 : 1;
  function set(value: number) {
    change(Math.round(Math.min(max, Math.max(min, value))));
  }
  return (
    <div
      tabIndex={0}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      className={styles.resize}
      data-side={side}
      onDoubleClick={collapse}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          e.stopPropagation();
          set(width + (e.key === "ArrowRight" ? 1 : -1) * direction * 20);
        } else if (e.key === "Enter") {
          e.preventDefault();
          collapse();
        }
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        const grip = e.currentTarget;
        const box = grip.parentElement!;
        const initial =
          side === "editor"
            ? box.getBoundingClientRect().width
            : grip.previousElementSibling!.getBoundingClientRect().width;
        const start = e.clientX;
        const limit =
          side === "editor"
            ? Math.max(min, box.parentElement!.clientWidth - 260)
            : Math.max(min, box.clientWidth - 220);
        grip.setPointerCapture(e.pointerId);
        grip.onpointermove = (event) =>
          set(Math.min(limit, initial + direction * (event.clientX - start)));
        grip.onlostpointercapture = () => {
          grip.onpointermove = null;
          grip.onlostpointercapture = null;
        };
      }}
    />
  );
}
