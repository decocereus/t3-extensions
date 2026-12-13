import type { ReactNode } from "react";
import { cn } from "~/lib/utils";
import styles from "./host.module.css";

/** A modal that the parent mounts and unmounts. Escape calls `close`. */
export function Dialog({
  label,
  icon,
  close,
  className,
  children,
}: {
  label: string;
  icon?: ReactNode;
  close: () => void;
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
    </dialog>
  );
}
