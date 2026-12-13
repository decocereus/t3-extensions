import { useEffect, useRef, useState, type Ref } from "react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { observeResize } from "~/lib/observeResize";
import { chatShareFor, readChatShare, splitLimits, splitToolWidth } from "./toolThreadState";
import styles from "./host.module.css";

const MIN = 370;
const MAX = 3000;
const CHAT_SHARE_KEY = "t3-tools:split:chat-share";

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

/** The chat's part of a tool thread's split, saved on this device for every tool thread. */
export function useChatShare() {
  const [share, setShare] = useState(() => readChatShare(localStorage.getItem(CHAT_SHARE_KEY)));
  return [
    share,
    (next: number) => {
      setShare(next);
      localStorage.setItem(CHAT_SHARE_KEY, String(next));
    },
  ] as const;
}

/** The divider between a tool thread's chat and its tool. */
export function SplitResize({
  share,
  change,
  ...props
}: {
  label: string;
  description: string;
  hint: string;
  share: number;
  change: (share: number) => void;
  collapse: () => void;
}) {
  const grip = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Measures the pane beside the sidebar, which the divider's limits depend on.
  useEffect(() => {
    let pane = grip.current?.parentElement?.parentElement;
    // T3 wraps the tool in an element without a box, which has no width of its own.
    while (pane && ["contents", "none"].includes(getComputedStyle(pane).display))
      pane = pane.parentElement;
    if (!pane) return;
    const measured = pane;
    return observeResize(measured, () => setAvailable(measured.clientWidth));
  }, []);

  const { min, max } = splitLimits(available);
  return (
    <Resize
      {...props}
      ref={grip}
      width={Math.round(splitToolWidth(available, share))}
      min={Math.round(min)}
      max={Math.round(max)}
      change={(width) => {
        if (available > 0) change(chatShareFor(available, width));
      }}
    />
  );
}

export function Resize({
  ref,
  label,
  description,
  hint,
  width,
  min = MIN,
  max = MAX,
  change,
  collapse,
}: {
  ref?: Ref<HTMLDivElement>;
  label: string;
  /** Keyboard instructions for assistive technology. */
  description: string;
  /** Pointer instructions, shown as a tooltip. */
  hint?: string;
  width: number;
  min?: number;
  max?: number;
  change: (size: number) => void;
  collapse: () => void;
}) {
  // The pane whose iframes are ignoring the pointer, and how to end a drag in progress.
  const shielded = useRef<HTMLElement | null>(null);
  const stopDrag = useRef<(() => void) | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Unmount removes the global pointer listeners and restores iframe interaction if the divider disappears mid-drag.
  useEffect(
    () => () => {
      stopDrag.current?.();
      shielded.current?.removeAttribute("data-resizing");
    },
    [],
  );

  function set(value: number) {
    change(Math.round(Math.min(max, Math.max(min, value))));
  }
  // A cross-origin iframe takes the pointer before capture reaches the divider, so a fast drag
  // would stop at the tool's edge. Turning off the pane's iframe hit testing hands the drag back.
  function shield(pane: HTMLElement) {
    pane.setAttribute("data-resizing", "");
    shielded.current = pane;
  }
  function unshield() {
    shielded.current?.removeAttribute("data-resizing");
    shielded.current = null;
  }
  const separator = (
    <div
      ref={ref}
      tabIndex={0}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-description={description}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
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
      // Hovering arms the shield, so the iframes stop taking the pointer before the press.
      onPointerEnter={(e) => {
        if (e.pointerType === "mouse") shield(e.currentTarget.parentElement!);
      }}
      onPointerLeave={() => {
        if (!stopDrag.current) unshield();
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        stopDrag.current?.();
        const grip = e.currentTarget;
        const box = grip.parentElement!;
        const initial = box.getBoundingClientRect().width;
        const start = e.clientX;
        const limit = Math.max(min, box.offsetParent!.clientWidth - 260);
        const pointer = e.pointerId;
        grip.setPointerCapture(pointer);
        shield(box);

        const move = (event: PointerEvent) => {
          if (event.pointerId !== pointer) return;
          // The button came up where no pointerup reached us.
          if (!(event.buttons & 1)) return stop();
          set(Math.min(limit, initial - (event.clientX - start)));
        };
        const end = (event: PointerEvent) => {
          if (event.pointerId === pointer) stop();
        };
        function stop() {
          window.removeEventListener("pointermove", move, true);
          window.removeEventListener("pointerup", end, true);
          window.removeEventListener("pointercancel", end, true);
          window.removeEventListener("blur", stop);
          grip.removeEventListener("lostpointercapture", stop);
          if (grip.hasPointerCapture(pointer)) grip.releasePointerCapture(pointer);
          stopDrag.current = null;
          unshield();
        }
        // Listening on the window keeps the drag whether or not capture has landed yet.
        window.addEventListener("pointermove", move, true);
        window.addEventListener("pointerup", end, true);
        window.addEventListener("pointercancel", end, true);
        window.addEventListener("blur", stop);
        grip.addEventListener("lostpointercapture", stop);
        stopDrag.current = stop;
      }}
    />
  );
  if (!hint) return separator;
  return (
    <Tooltip>
      <TooltipTrigger render={separator} />
      <TooltipPopup side="right">{hint}</TooltipPopup>
    </Tooltip>
  );
}
