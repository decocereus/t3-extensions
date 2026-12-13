// The old command for Git plugins. Use `npm run ext` for packages and directories.
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { root, pluginInfo } from "../host/registry.mjs";
import { run } from "./ext.mjs";

const [action = "list", value, ...rest] = process.argv.slice(2);

function install(value, commit) {
  if (!/^[0-9a-f]{40}$/.test(commit ?? "")) throw Error("Install requires a full pinned Git SHA.");
  if (!value) throw Error("Provide the plugin Git repository.");
  const remote = URL.parse(value);
  if (
    remote &&
    (remote.protocol !== "https:" ||
      remote.username ||
      remote.password ||
      remote.search ||
      remote.hash)
  )
    throw Error("Use a credential-free HTTPS Git URL or a local Git path.");
  const cache = join(root, ".build");
  mkdirSync(cache, { recursive: true });
  const temp = mkdtempSync(join(cache, "install-"));
  try {
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: temp,
        encoding: "utf8",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      }).trim();
    git("init", "-q");
    git("fetch", "--no-tags", "--depth=1", remote ? remote.href : resolve(value), commit);
    if (git("rev-parse", "FETCH_HEAD") !== commit) throw Error("Downloaded commit mismatch.");
    if (
      git("ls-tree", "-r", commit)
        .split("\n")
        .some((row) => !/^100(644|755) blob /.test(row))
    )
      throw Error("Plugins cannot include symlinks or submodules.");
    git("checkout", "-q", "--detach", commit);
    const { id } = JSON.parse(readFileSync(join(temp, "plugin.json"), "utf8"));
    pluginInfo(id, temp);
    const dest = join(root, "plugins", id);
    if (existsSync(dest)) throw Error("Plugin already exists. No files overwritten.");
    rmSync(join(temp, ".git"), { recursive: true });
    renameSync(temp, dest);
    console.log(
      "Installed disabled:",
      id,
      commit,
      "\nReview the code before enabling. Native code runs with your account's access." +
        "\nRestart a running companion to find it. Then run: npm run ext -- enable " +
        id +
        " --allow-native",
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

try {
  if (action === "install") install(value, rest[0]);
  else if (action === "list" && value === undefined) await run(["list"]);
  else if (["enable", "disable"].includes(action) && value) await run([action, value, ...rest]);
  else
    throw Error(
      "Use list, install <git-url-or-path> <commit>, enable <id> [--allow-native] or disable <id>.",
    );
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
