import { execFileSync } from "node:child_process";
import { requireStopped, run } from "./upstream.mjs";
import { root } from "./upstream-lib.mjs";

if (process.argv.includes("--prepare-only")) await run("overlay");
else {
  requireStopped();
  execFileSync(process.execPath, ["scripts/build-extensions.mjs"], { cwd: root, stdio: "inherit" });
  await run("build", process.argv.slice(2));
}
