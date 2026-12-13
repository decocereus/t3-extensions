import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const bridge = fileURLToPath(new URL("../../../host/mcp.mjs", import.meta.url));
const defaultConnection = fileURLToPath(
  new URL("../../../Frontend/studio-connect.json", import.meta.url),
);
const extra = process.argv.slice(2);
const hasFlag = (flag) => extra.some((arg) => arg === flag || arg.startsWith(flag + "="));
const args = [
  bridge,
  ...(hasFlag("--extension") ? [] : ["--extension", "studio"]),
  ...(hasFlag("--connection") ? [] : ["--connection", defaultConnection]),
  ...extra,
];

const child = spawn(process.execPath, args, { stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("error", (error) => {
  console.error(error.message);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
