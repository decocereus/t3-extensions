import { spawn } from "node:child_process";
import { join } from "node:path";
import { recordFailure } from "../scripts/companion.mjs";
import { status } from "../scripts/upstream.mjs";
import { installedVersion, versionOf } from "../scripts/upstream-lib.mjs";
import { root } from "./registry.mjs";

// `handoff` stops this companion, replaces its files and starts it again. Only the running
// companion can do that, so a release update needs it. A frontend update runs in a child.
export function updates({
  launch = spawn,
  installed = installedVersion,
  state = status,
  handoff,
  forget = () => recordFailure(null),
} = {}) {
  let phase = "idle",
    error = "",
    waiting = null;
  function snapshot() {
    const saved = state();
    return { ...saved, phase, error: error || saved.failure || "", restarting: waiting !== null };
  }
  function restart(action) {
    if (!handoff) throw Error("Restart the companion to install this update.");
    forget();
    phase = "applying";
    error = "";
    waiting = action;
    return snapshot();
  }
  function begin(action, version, current, build) {
    if (phase !== "idle") throw Error("An update is already running.");
    if (!["prepare", "apply", "stage", "rollback"].includes(action)) throw Error("Unknown action.");
    const saved = state();
    if (action === "rollback") {
      if (saved.rollbackKind !== "release") throw Error("No previous Tools release is saved.");
      return restart(action);
    }
    const staging = action === "stage";
    const target = versionOf(version);
    installed(staging ? versionOf(current) : target);
    if (action === "apply" && build !== undefined && saved.build !== build)
      throw Error("The staged build changed. Prepare the release again.");
    if (action === "apply" && saved.ready !== "v" + target)
      throw Error("Prepare the matching release first.");
    if (action === "apply" && saved.kind === "release") return restart(action);
    if (saved.failure) forget();
    const child = launch(
      process.execPath,
      [
        join(root, "scripts/upstream.mjs"),
        staging ? "prepare" : action,
        staging ? "--version" : "--installed",
        target,
        ...(action === "apply" && build !== undefined ? ["--build", build] : []),
      ],
      {
        cwd: root,
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    phase = action === "apply" ? "applying" : "building";
    error = "";
    let tail = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      tail = (tail + chunk).slice(-4096);
    });
    child.on("error", () => {
      error = "Unable to launch the updater.";
    });
    child.once("close", (code) => {
      phase = "idle";
      if (code !== 0 && !error)
        error = tail.trim().split("\n").at(-1)?.slice(0, 300) || "Update interrupted.";
    });
    return snapshot();
  }
  return {
    snapshot,
    begin,
    applying: () => phase === "applying",
    restarting: () => waiting !== null,
    // Work that started before the companion stopped accepting changes keeps the old release.
    cancel() {
      if (!waiting) return;
      waiting = null;
      phase = "idle";
    },
    commit() {
      if (waiting) handoff(waiting);
    },
  };
}
