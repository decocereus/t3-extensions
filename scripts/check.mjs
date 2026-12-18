import { execFileSync } from "node:child_process";
import { requireStopped, run } from "./upstream.mjs";
import { root } from "./upstream-lib.mjs";

const node = (...args) => execFileSync(process.execPath, args, { cwd: root, stdio: "inherit" });
requireStopped();
node("scripts/toolchain.mjs", "lint");
node("scripts/toolchain.mjs", "fmt:check");
node("scripts/build-extensions.mjs", "--check");
// The other host tests run inside the host check below. Name each trusted plugin here, because
// plugins/ can also hold disabled, unreviewed installs whose tests must never run.
node(
  "--test",
  "apps/setup/*.test.mjs",
  "host/*-e2e.test.mjs",
  "plugins/studio/server/*.test.mjs",
  "plugins/clips/server/*.test.mjs",
  "delivery/*.test.mjs",
);
await run("check");
