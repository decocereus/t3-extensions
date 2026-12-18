// Runs locked lint, format, and typecheck tools from packages/web-build without root runtime deps.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const root = NodePath.join(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
export const toolchainDir = NodePath.join(root, "packages/web-build");

export function ensureToolchain() {
  const stamp = NodePath.join(toolchainDir, "node_modules/.t3-lock");
  const lock = NodeCrypto.createHash("sha256")
    .update(NodeFS.readFileSync(NodePath.join(toolchainDir, "package-lock.json")))
    .digest("hex");
  if (NodeFS.existsSync(stamp) && NodeFS.readFileSync(stamp, "utf8") === lock) return;
  const { status, error } = NodeChildProcess.spawnSync(
    "npm",
    ["ci", "--prefix", toolchainDir, "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: root, stdio: "inherit" },
  );
  if (error) throw error;
  if (status !== 0) throw Error("Could not install the locked toolchain.");
  NodeFS.writeFileSync(stamp, lock);
}

function runBin(name, args) {
  ensureToolchain();
  const bin = NodePath.join(toolchainDir, "node_modules/.bin", name);
  const { status, error } = NodeChildProcess.spawnSync(bin, args, {
    cwd: root,
    stdio: "inherit",
  });
  if (error) throw error;
  if (status !== 0) process.exit(status ?? 1);
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "lint") {
    const targets = rest.length
      ? rest
      : [
          "apps",
          "delivery",
          "host",
          "packages/sdk",
          "packages/web-build/build.mjs",
          "plugins/studio",
          "plugins/clips",
          "scripts",
        ];
    runBin("oxlint", ["-c", ".oxlintrc.json", ...targets]);
  } else if (command === "fmt") {
    runBin("oxfmt", ["-c", ".oxfmtrc.json", ...(rest.length ? rest : ["."])]);
  } else if (command === "fmt:check") {
    runBin("oxfmt", ["--check", "-c", ".oxfmtrc.json", ...(rest.length ? rest : ["."])]);
  } else if (command === "typecheck") {
    ensureToolchain();
    const { typecheck } = await import("../packages/web-build/build.mjs");
    typecheck();
  } else {
    throw Error("Usage: node scripts/toolchain.mjs <lint|fmt|fmt:check|typecheck> [args...]");
  }
}
