import { useEffect, useState } from "react";
import { Check, CircleAlert, LoaderCircle, X } from "lucide-react";
import { Button } from "@t3/sdk/ui";
import { isGenerating, type Snapshot } from "../shared/model";
import styles from "./studio.module.css";

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  // Show wall time during an existing provider job, including after reopening Studio.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - since) / 1000));
  return (
    <code>
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </code>
  );
}

export function GenerationStatus({
  job,
  show,
  act,
}: {
  job: NonNullable<Snapshot["job"]>;
  show: () => void;
  act: (action: "retry" | "archive" | "cancel") => void;
}) {
  const [dismissed, dismiss] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const pending = isGenerating(job);
  if (job.status === "archived" || (dismissed && !pending && job.status !== "interrupted"))
    return null;
  const title = {
    submitting: "Submitting to Sume…",
    waiting: "Generating video…",
    preparing: "Preparing preview…",
    complete: "Video ready",
    interrupted: "Generation interrupted",
    archived: "Receipt archived",
    cancelled: "Generation cancelled",
  }[job.status];
  return (
    <div className={styles.job} data-failed={job.status === "interrupted"}>
      {pending ? (
        <LoaderCircle className={styles.spin} />
      ) : job.status === "complete" ? (
        <Check />
      ) : (
        <CircleAlert />
      )}
      <div>
        <div role="status">{title}</div>
        <small>
          {[job.model, job.usd !== undefined ? "$" + job.usd : undefined, job.name]
            .filter(Boolean)
            .join(" · ")}
        </small>
      </div>
      {pending && job.startedAt && <Elapsed since={job.startedAt} />}
      {job.status === "complete" && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            show();
            dismiss(true);
          }}
        >
          Show in Media
        </Button>
      )}
      {job.status === "waiting" && job.id && (
        <Button variant="outline" size="sm" onClick={() => act("cancel")}>
          Cancel if queued
        </Button>
      )}
      {job.key === "invalid" && <small role="alert">{job.error}</small>}
      {job.status === "interrupted" && job.key !== "invalid" && (
        <>
          {(job.id || !!job.spec) && (
            <Button variant="outline" size="sm" onClick={() => act("retry")}>
              {job.id ? "Resume job" : "Retry same request"}
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              if (confirm) act("archive");
              else setConfirm(true);
            }}
          >
            {confirm ? "Confirm archive" : "Archive"}
          </Button>
          {confirm && (
            <Button variant="ghost" size="sm" onClick={() => setConfirm(false)}>
              Back
            </Button>
          )}
          <small role="alert">
            {confirm
              ? "Archiving leaves the job with Sume. Check your account before starting another paid job."
              : job.error}{" "}
            {job.id}
          </small>
        </>
      )}
      {!pending && job.status !== "interrupted" && (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Dismiss generation status"
          onClick={() => dismiss(true)}
        >
          <X />
        </Button>
      )}
    </div>
  );
}
