import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { root } from "../host/registry.mjs";

function check(cwd, command, args) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

check(root, "npm", ["test"]);
check(root, process.execPath, ["scripts/build.mjs"]);
const upstream = join(root, ".build", "upstream");
const tsgo = join(upstream, "node_modules", ".bin", "effect-tsgo");
check(upstream, tsgo, ["tsc", "-p", "apps/web", "--noEmit"]);
check(upstream, tsgo, [
  "vp",
  "lint",
  "apps/web/src/extensions",
  "apps/web/src/components/ChatView.tsx",
  "apps/web/src/components/chat/ChatHeader.tsx",
]);
