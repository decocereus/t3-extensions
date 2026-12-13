import { spawn } from "node:child_process";
import { join } from "node:path";
import { root } from "./registry.mjs";
import { status } from "../scripts/upstream.mjs";
import { installedVersion, versionOf } from "../scripts/upstream-lib.mjs";

export function updates({ launch = spawn, installed = installedVersion, state = status } = {}) {
  let phase = "idle",
    error = "";
  function snapshot() {
    return { ...state(), phase, error };
  }
  function begin(action, version, current, build) {
    if (phase !== "idle") throw Error("An update is already running.");
    if (!["prepare", "apply", "stage"].includes(action)) throw Error("Unknown action.");
    const staging = action === "stage";
    const target = versionOf(version);
    installed(staging ? versionOf(current) : target);
    if (action === "apply" && build !== undefined && state().build !== build)
      throw Error("The staged build changed. Prepare the release again.");
    if (action === "apply" && state().ready !== "v" + target)
      throw Error("Prepare the matching release first.");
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
  return { snapshot, begin, applying: () => phase === "applying" };
}
