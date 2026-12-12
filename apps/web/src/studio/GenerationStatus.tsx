import { useEffect, useState } from "react";
import { useGT } from "gt-react";
import { Check, CircleAlert, LoaderCircle, X } from "lucide-react";
import { Button } from "../components/ui/button";
import { isGenerating, type Snapshot } from "./model";
import styles from "./studio.module.css";

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Show wall time during an existing provider job, including after reopening Studio.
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
  const gt = useGT();
  const [dismissed, dismiss] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const pending = isGenerating(job);
  if (job.status === "archived" || (dismissed && !pending && job.status !== "interrupted"))
    return null;
  const title = {
    submitting: gt`Submitting to Sume…`,
    waiting: gt`Generating video…`,
    preparing: gt`Preparing preview…`,
    complete: gt`Video ready`,
    interrupted: gt`Generation interrupted`,
    archived: gt`Receipt archived`,
    cancelled: gt`Generation cancelled`,
  }[job.status];
  return (
    <div className={styles.job} data-failed={job.status === "interrupted"}>
      {pending ? (
        <LoaderCircle className="motion-safe:animate-spin" />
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
        >{gt`Show in Media`}</Button>
      )}
      {job.status === "waiting" && job.id && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => act("cancel")}
        >{gt`Cancel if queued`}</Button>
      )}
      {job.key === "invalid" && <small role="alert">{job.error}</small>}
      {job.status === "interrupted" && job.key !== "invalid" && (
        <>
          {(job.id || !!job.spec) && (
            <Button variant="outline" size="sm" onClick={() => act("retry")}>
              {job.id ? gt`Resume job` : gt`Retry same request`}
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
            {confirm ? gt`Confirm archive` : gt`Archive`}
          </Button>
          {confirm && (
            <Button variant="ghost" size="sm" onClick={() => setConfirm(false)}>{gt`Back`}</Button>
          )}
          <small role="alert">
            {confirm
              ? gt`Archiving leaves the job with Sume. Check your account before starting another paid job.`
              : job.error}{" "}
            {job.id}
          </small>
        </>
      )}
      {!pending && job.status !== "interrupted" && (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={gt`Dismiss generation status`}
          onClick={() => dismiss(true)}
        >
          <X />
        </Button>
      )}
    </div>
  );
}
