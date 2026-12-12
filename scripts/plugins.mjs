import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import {
  readFileSync,
  readdirSync,
  writeFileSync,
  renameSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { root, registry, config, pluginInfo } from "../host/registry.mjs";
const [action = "list", value, commit] = process.argv.slice(2);
const dir = join(root, "plugins");
const ids = registry().map((p) => p.id);
function save(next) {
  registry(next);
  const file = config + "." + process.pid;
  writeFileSync(file, JSON.stringify(next, null, 2) + "\n", { flag: "wx" });
  renameSync(file, config);
  console.log("Rebuild the frontend and restart the companion to apply the change.");
}
if (action === "list") {
  for (const name of readdirSync(dir)) {
    if (!existsSync(join(dir, name, "plugin.json"))) continue;
    const info = pluginInfo(name);
    console.log(ids.includes(info.id) ? "enabled " : "disabled", info.id, info.version, info.name);
  }
} else if (action === "enable") {
  if (!ids.includes(value)) save([...ids, value]);
} else if (action === "disable") {
  if (ids.includes(value)) save(ids.filter((id) => id !== value));
} else if (action === "install") {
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
    const dest = join(dir, id);
    if (existsSync(dest)) throw Error("Plugin already exists. No files overwritten.");
    rmSync(join(temp, ".git"), { recursive: true });
    renameSync(temp, dest);
    console.log(
      "Installed disabled:",
      id,
      commit,
      "\nReview the code before enabling. Plugins have desktop and local process permissions.",
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
} else throw Error("Use list, install <git-url-or-path> <commit>, enable <id> or disable <id>.");
