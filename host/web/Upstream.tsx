import { useEffect, useState } from "react";
import { part, plural, useGT } from "gt-react";
import { Blocks, RefreshCw } from "lucide-react";
import { useDesktopUpdateState } from "~/state/desktopUpdate";
import { Button } from "~/components/ui/button";
import { frontendVersion } from "./registry.generated";
import { fetchUpdates, message, runUpdate } from "./api";
import { waitForRestart } from "./desktopSync";
import { Dialog } from "./Dialog";
import { updateStep } from "./state";
import type { UpdateStatus } from "./types";
import styles from "./host.module.css";

const IDLE_MS = 60_000;
const BUSY_MS = 1200;

/**
 * Shows when this window needs another Tools build, when the feed has a newer Tools release or
 * when an installed extension has an update. The user starts every download and restart.
 */
export function Upstream({
  base,
  openExtensions,
}: {
  base: string;
  openExtensions?: (() => void) | undefined;
}) {
  const gt = useGT();
  const version = useDesktopUpdateState()?.currentVersion;
  const mismatch = Boolean(version && version !== frontendVersion);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<UpdateStatus>();
  const [error, setError] = useState("");
  const [waiting, setWaiting] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const step = restarting ? "installing" : updateStep(state, version, mismatch);
  const busy = step === "building" || step === "installing";
  const problem = error || state?.error;
  const extensions = state?.updates?.extensions ?? [];

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Follows the companion's checks and builds, which continue while this dialog is closed.
  useEffect(() => {
    if (waiting || restarting) return;
    let live = true;
    let timer: number | undefined;
    const refresh = async () => {
      let next: UpdateStatus | undefined;
      try {
        next = await fetchUpdates(base);
        if (!live) return;
        setState(next);
      } catch {
        if (live && open) setError(gt`Restart the companion to check updates.`);
      }
      const active = next && (next.phase !== "idle" || next.updates?.checking);
      if (live) timer = window.setTimeout(refresh, active ? BUSY_MS : IDLE_MS);
    };
    void refresh();
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [open, waiting, restarting, base, gt]);

  async function run(action: "check" | "prepare" | "apply") {
    setWaiting(true);
    setError("");
    try {
      const build = state?.build;
      const next = await runUpdate(base, action, {
        version,
        ...(action === "apply" && build && { build }),
      });
      setState(next);
      if (!next.restarting || !build) return;
      setRestarting(true);
      const done = await waitForRestart(build);
      if (done.error) throw Error(done.error);
      window.location.reload();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setRestarting(false);
      setWaiting(false);
    }
  }

  function description() {
    if (step === "building") return gt`Preparing the update. You can keep working.`;
    if (step === "installing")
      return restarting || state?.restarting
        ? gt`Installing the update and restarting the companion…`
        : gt`Installing the checked build…`;
    if (step === "reload") return gt`Update installed. Reload this window to finish.`;
    if (step === "install")
      return state?.kind === "release"
        ? gt`The update is ready. Save your work first. The companion restarts and T3 Code reloads, which clears undo history. If Studio changed, approve its agent tools again.`
        : gt`The build is ready. Save your work first, because T3 Code may reload and clear undo history.`;
    if (step === "manual")
      return gt`A newer Tools package is available, but this installation cannot update itself. Install the new package by hand.`;
    if (step === "none") return gt`Tools is up to date.`;
    return mismatch
      ? gt`Get the Tools build that matches this version of T3 Code. Building from source needs Git and Vite+.`
      : gt`A newer Tools release is available for this version of T3 Code. Your projects and extension settings stay in place.`;
  }

  // Keep an open dialog, so it can still show that everything is done or that the restart failed.
  if (step === "none" && !extensions.length && !open) return null;
  const label = mismatch ? gt`Repair Tools` : gt`Update Tools`;
  return (
    <>
      {step === "none" && !open ? (
        openExtensions && (
          <Button variant="outline" size="sm" onClick={openExtensions}>
            <Blocks />
            {gt`${plural({ count: extensions.length }, { one: part`${{ count: extensions.length }} update`, other: part`${{ count: extensions.length }} updates` })}`}
          </Button>
        )
      ) : (
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            setOpen(true);
            setError("");
          }}
        >
          <RefreshCw />
          {label}
        </Button>
      )}
      {open && (
        <Dialog label={label} icon={<RefreshCw />} close={() => setOpen(false)}>
          {mismatch && (
            <small>{gt`T3 Code ${{ version: version ?? "" }} with Tools for ${{ target: frontendVersion }}`}</small>
          )}
          <div role="status">{description()}</div>
          {problem && <small role="alert">{problem}</small>}
          {extensions.length > 0 && (
            <small>
              {gt`Extension updates: ${{ list: extensions.map((item) => item.name + " " + item.version).join(", ") }}`}
            </small>
          )}
          <div className={styles["st-row"]}>
            <Button variant="outline" size="sm" onClick={() => setOpen(false)}>{gt`Close`}</Button>
            {extensions.length > 0 && openExtensions && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setOpen(false);
                  openExtensions();
                }}
              >{gt`Review extensions`}</Button>
            )}
            {(step === "none" || step === "manual") && (
              <Button
                variant="outline"
                size="sm"
                disabled={waiting}
                onClick={() => void run("check")}
              >{gt`Check again`}</Button>
            )}
            {step === "install" && problem && (
              <Button
                variant="outline"
                size="sm"
                disabled={waiting}
                onClick={() => void run("prepare")}
              >{gt`Prepare again`}</Button>
            )}
            {step === "reload" ? (
              <Button
                size="sm"
                onClick={() => window.location.reload()}
              >{gt`Reload window`}</Button>
            ) : (
              step !== "none" &&
              step !== "manual" && (
                <Button
                  size="sm"
                  disabled={busy || waiting || !state}
                  onClick={() => void run(step === "install" ? "apply" : "prepare")}
                >
                  {step !== "install"
                    ? gt`Prepare update`
                    : state?.kind === "release"
                      ? gt`Install and restart`
                      : gt`Apply and reload`}
                </Button>
              )
            )}
          </div>
        </Dialog>
      )}
    </>
  );
}
