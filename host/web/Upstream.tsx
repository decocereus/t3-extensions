import { useEffect, useState } from "react";
import { useGT } from "gt-react";
import { RefreshCw } from "lucide-react";
import { useDesktopUpdateState } from "~/state/desktopUpdate";
import { Button } from "~/components/ui/button";
import { frontendVersion } from "./registry.generated";
import { call, message } from "./api";
import { Dialog } from "./Dialog";
import styles from "./host.module.css";

type Status = {
  phase: "idle" | "building" | "applying";
  ready: string | null;
  pin: string;
  error: string;
};

export function Upstream({ base }: { base: string }) {
  const gt = useGT();
  const version = useDesktopUpdateState()?.currentVersion;
  const mismatch = version && version !== frontendVersion;
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<Status>();
  const [error, setError] = useState("");
  const [waiting, setWaiting] = useState(false);
  const ready = state?.ready === "v" + version;
  const busy = state?.phase === "building" || state?.phase === "applying";
  const applied = mismatch && state?.pin === "v" + version && state?.phase === "idle" && !ready;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Follow the companion's build across dialog closes and thread switches.
  useEffect(() => {
    if (!open || waiting) return;
    let live = true;
    let timer: number | undefined;
    const refresh = async () => {
      try {
        const next = await call<Status>(base, "upstream");
        if (!live) return;
        setState(next);
        if (next.phase !== "idle") timer = window.setTimeout(refresh, 1200);
      } catch {
        if (live) setError(gt`Restart the companion to check updates.`);
      }
    };
    void refresh();
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [open, waiting, base, gt]);
  async function update(apply: boolean) {
    setWaiting(true);
    setError("");
    try {
      const next = await call<Status>(base, apply ? "upstream/apply" : "upstream/prepare", {
        version,
      });
      setState(next);
    } catch (e) {
      setError(message(e));
    } finally {
      setWaiting(false);
    }
  }
  function description() {
    if (state?.phase === "building") return gt`Preparing the matching build. You can keep working.`;
    if (state?.phase === "applying") return gt`Installing the checked build…`;
    if (applied) return gt`Update installed. Reload this window to finish.`;
    if (ready)
      return gt`The build is ready. Save your work first, because T3 Code may reload and clear undo history.`;
    return gt`Get the Tools build that matches this version of T3 Code. Building from source needs Git and Vite+.`;
  }
  if (!mismatch) return null;
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          setOpen(true);
          setError("");
          setState(undefined);
        }}
      >
        <RefreshCw />
        {gt`Repair Tools`}
      </Button>
      {open && (
        <Dialog label={gt`Repair Tools`} icon={<RefreshCw />} close={() => setOpen(false)}>
          <small>{gt`T3 Code ${{ version }} with Tools for ${{ target: frontendVersion }}`}</small>
          <div role="status">{description()}</div>
          {(error || state?.error) && <small role="alert">{error || state?.error}</small>}
          <div className={styles["st-row"]}>
            <Button variant="outline" size="sm" onClick={() => setOpen(false)}>{gt`Close`}</Button>
            {!applied && (
              <Button
                size="sm"
                disabled={busy || waiting || !state}
                onClick={() => void update(ready)}
              >
                {ready ? gt`Apply and reload` : gt`Prepare update`}
              </Button>
            )}
            {ready && !busy && (error || state?.error) && (
              <Button
                variant="outline"
                size="sm"
                disabled={waiting}
                onClick={() => void update(false)}
              >{gt`Retry`}</Button>
            )}
            {applied && (
              <Button
                size="sm"
                onClick={() => window.location.reload()}
              >{gt`Reload window`}</Button>
            )}
          </div>
        </Dialog>
      )}
    </>
  );
}
