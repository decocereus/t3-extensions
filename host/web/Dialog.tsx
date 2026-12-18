import type { ReactNode } from "react";
import { X } from "lucide-react";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/utils";
import styles from "./host.module.css";

/** A modal that the parent mounts and unmounts. Escape calls `close`. */
export function Dialog({
  label,
  icon,
  close,
  closeLabel,
  className,
  children,
}: {
  label: string;
  icon?: ReactNode;
  close: () => void;
  /** Names and shows a close button in the title row. */
  closeLabel?: string;
  className?: string | undefined;
  children: ReactNode;
}) {
  return (
    <dialog
      className={cn(styles["st-settings"], className)}
      aria-label={label}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      ref={(element) => {
        if (element && !element.open) element.showModal();
      }}
    >
      <strong className={styles.dialogTitle}>
        {icon}
        {label}
      </strong>
      {children}
      {/* Last, so `showModal` focuses the first control in `children` instead. */}
      {closeLabel && (
        <span className={styles.dialogClose}>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={closeLabel}
            onClick={close}
          >
            <X />
          </Button>
        </span>
      )}
    </dialog>
  );
}
