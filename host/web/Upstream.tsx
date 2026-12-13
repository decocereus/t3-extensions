import { useEffect, useState } from "react";
import { useGT } from "gt-react";
import { RefreshCw } from "lucide-react";
import { useDesktopUpdateState } from "~/state/desktopUpdate";
import { Button } from "~/components/ui/button";
import { frontendVersion } from "./registry.generated";
import { call, message } from "./api";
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
    if (state?.phase === "building")
      return gt`Building and testing the matching T3 release. You can close this dialog and keep working.`;
    if (state?.phase === "applying") return gt`Installing the checked build…`;
    if (applied) return gt`Update installed. Reload this window to finish.`;
    if (!version) return gt`Open Tools in the desktop app to check compatibility.`;
    if (!mismatch)
      return gt`Your frontend matches T3 Code. Use the desktop app to update T3 as usual.`;
    if (ready)
      return gt`The build passed its checks. Save your work before applying. T3 may reload all windows and clear undo history.`;
    return gt`Build the matching T3 release with your enabled tools. This downloads source and dependencies and requires Git and Vite+ on this Mac.`;
  }
  const title = mismatch ? gt`Update Tools for this T3 version` : gt`Frontend updates`;
  return (
    <>
      <Button
        variant={mismatch ? "outline" : "ghost"}
        size={mismatch ? "sm" : "icon-sm"}
        title={title}
        aria-label={title}
        onClick={() => {
          setOpen(true);
          setError("");
          setState(undefined);
        }}
      >
        <RefreshCw />
        {mismatch && gt`Update`}
      </Button>
      {open && (
        <dialog
          className={styles["st-settings"]}
          aria-label={gt`Frontend updates`}
          onCancel={() => setOpen(false)}
          ref={(el) => {
            if (el && !el.open) el.showModal();
          }}
        >
          <strong>{gt`Frontend updates`}</strong>
          <div>
            <div>
              {gt`T3 Code`} · {version || gt`Version unavailable`}
            </div>
            <div>
              {gt`Custom frontend`} · {frontendVersion}
            </div>
          </div>
          <div role="status">{description()}</div>
          {(error || state?.error) && <small role="alert">{error || state?.error}</small>}
          <div className={styles["st-row"]}>
            <Button variant="outline" size="sm" onClick={() => setOpen(false)}>{gt`Close`}</Button>
            {mismatch && !applied && (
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
              >{gt`Rebuild`}</Button>
            )}
            {applied && (
              <Button
                size="sm"
                onClick={() => window.location.reload()}
              >{gt`Reload window`}</Button>
            )}
          </div>
        </dialog>
      )}
    </>
  );
}
