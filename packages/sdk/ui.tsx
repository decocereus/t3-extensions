import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from "react";
import { createPortal } from "react-dom";
import type { ViewStorage } from "./index.ts";

export interface ButtonProps extends ComponentProps<"button"> {
  variant?: "default" | "outline" | "ghost";
  size?: "default" | "sm" | "icon-sm";
}
export function Button({ variant = "default", size = "default", ...props }: ButtonProps) {
  return (
    <button type="button" {...props} data-slot="button" data-variant={variant} data-size={size} />
  );
}

export function Switch({
  checked,
  onCheckedChange,
  size = "default",
  ...props
}: Omit<ComponentProps<"button">, "onClick" | "children"> & {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  size?: "default" | "sm";
}) {
  return (
    <button
      {...props}
      type="button"
      role="switch"
      aria-checked={checked}
      data-slot="switch"
      data-size={size}
      onClick={() => onCheckedChange(!checked)}
    >
      <span />
    </button>
  );
}

const TOOLTIP_DELAY_MS = 600;
const TOOLTIP_GAP = 4;
const VIEW_EDGE = 5;

function TooltipPopup({
  label,
  anchor,
  close,
}: {
  label: string;
  anchor: HTMLElement;
  close: () => void;
}) {
  const popup = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = popup.current;
    if (!node) return;
    // The top layer keeps the tooltip above modal dialogs and outside scroll containers.
    if (!node.matches(":popover-open")) node.showPopover();
    const box = anchor.getBoundingClientRect();
    const above = box.top - node.offsetHeight - TOOLTIP_GAP;
    const centered = box.left + (box.width - node.offsetWidth) / 2;
    const rightmost = window.innerWidth - node.offsetWidth - VIEW_EDGE;
    node.style.top = (above < VIEW_EDGE ? box.bottom + TOOLTIP_GAP : above) + "px";
    node.style.left = Math.max(VIEW_EDGE, Math.min(centered, rightmost)) + "px";
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Re-measure tooltip width when label text changes.
  }, [anchor, label]);
  useEffect(() => {
    window.addEventListener("scroll", close, true);
    return () => window.removeEventListener("scroll", close, true);
  }, [close]);
  return createPortal(
    <div ref={popup} popover="manual" role="tooltip" data-slot="tooltip">
      {label}
    </div>,
    document.body,
  );
}

type TooltipHandlers =
  | "aria-label"
  | "onPointerEnter"
  | "onPointerLeave"
  | "onPointerDown"
  | "onFocus"
  | "onBlur";

/** A ghost button whose accessible name also shows as a tooltip on hover and keyboard focus. */
export function ToolButton({
  label,
  ...props
}: Omit<ButtonProps, TooltipHandlers> & { label: string }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const timer = useRef<number>(undefined);
  const [hide] = useState(() => () => {
    clearTimeout(timer.current);
    setAnchor(null);
  });
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        {...props}
        aria-label={label}
        onPointerEnter={(e) => {
          if (e.pointerType === "touch") return;
          const node = e.currentTarget;
          clearTimeout(timer.current);
          timer.current = window.setTimeout(() => setAnchor(node), TOOLTIP_DELAY_MS);
        }}
        onPointerLeave={hide}
        onPointerDown={hide}
        onFocus={(e) => {
          if (e.currentTarget.matches(":focus-visible")) setAnchor(e.currentTarget);
        }}
        onBlur={hide}
      />
      {anchor && !props.disabled && <TooltipPopup label={label} anchor={anchor} close={hide} />}
    </>
  );
}

export function usePanelWidth(storage: ViewStorage, storageKey: string, fallback: number) {
  const [size, resize] = useState(() => Number(storage.get(storageKey)) || fallback);
  return [
    size,
    (width: number) => {
      resize(width);
      storage.set(storageKey, String(width));
    },
  ] as const;
}

/** A vertical separator that resizes the element before it, by pointer or arrow keys. */
export function Resize({
  label,
  width,
  change,
  collapse,
  min = 160,
  max = 520,
  reserve = 220,
}: {
  label: string;
  width: number;
  change: (width: number) => void;
  collapse: () => void;
  min?: number;
  max?: number;
  /** Space to leave for the rest of the parent while dragging. */
  reserve?: number;
}) {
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
      data-slot="resize"
      onDoubleClick={collapse}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          e.stopPropagation();
          set(width + (e.key === "ArrowRight" ? 20 : -20));
        } else if (e.key === "Enter") {
          e.preventDefault();
          collapse();
        }
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        const grip = e.currentTarget;
        const initial = grip.previousElementSibling!.getBoundingClientRect().width;
        const start = e.clientX;
        const limit = Math.max(min, grip.parentElement!.clientWidth - reserve);
        grip.setPointerCapture(e.pointerId);
        grip.onpointermove = (event) => set(Math.min(limit, initial + event.clientX - start));
        grip.onlostpointercapture = () => {
          grip.onpointermove = null;
          grip.onlostpointercapture = null;
        };
      }}
    />
  );
}
