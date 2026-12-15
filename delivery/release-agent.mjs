// Launchd cannot always read a checkout under Documents. Install the reviewed commit beside
// the publisher settings. Never pull or run new publisher code without another install.
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  mkdtempSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { publisherFeed, releaseRevision, signingKey } from "./local-release.mjs";
import { requireCurrentSupport } from "./current.mjs";
import { root, readJSON } from "../scripts/upstream-lib.mjs";
import { settings } from "../scripts/prebuilt.mjs";

process.umask(0o077);
const home = homedir();
const label = "com.decocereus.t3extensions.publisher";
const domain = "gui/" + process.getuid();
const service = domain + "/" + label;
const plist = join(home, "Library/LaunchAgents", label + ".plist");
const base = join(dirname(settings), "publisher", "automatic");
const checkout = join(base, "source");
const status = join(base, "status.json");
const log = join(base, "release.log");
const launch = (...args) => execFileSync("/bin/launchctl", args, { encoding: "utf8" });
const loaded = () =>
  spawnSync("/bin/launchctl", ["print", service], { stdio: "ignore" }).status === 0;
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", timeout: 60000 }).trim();
function guard() {
  if (existsSync(plist)) {
    const data = JSON.parse(
      execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist]),
    );
    if (data.Label !== label || data.WorkingDirectory !== checkout)
      throw Error("Another app owns this login item.");
  } else if (loaded()) throw Error("An unrecognized publisher job is running.");
}
function stop() {
  guard();
  if (loaded()) {
    if (/^\s*pid = \d+/m.test(launch("print", service)))
      throw Error("Publisher is busy. Finish this run first.");
    launch("bootout", service);
  }
  rmSync(plist, { force: true });
}
async function install() {
  guard();
  const revision = releaseRevision(root, true);
  signingKey();
  await requireCurrentSupport(publisherFeed());
  const path = [
    dirname(process.execPath),
    join(home, ".vite-plus/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].join(":");
  for (const command of ["vp", "npm", "ffmpeg", "ffprobe", "git"]) {
    if (spawnSync("/usr/bin/which", [command], { env: { PATH: path } }).status !== 0)
      throw Error("Missing " + command);
  }
  mkdirSync(base, { recursive: true, mode: 0o700 });
  mkdirSync(dirname(plist), { recursive: true });
  const stage = mkdtempSync(join(base, "install-"));
  const prev = join(stage, "previous");
  const source = join(stage, "source");
  const existing = existsSync(plist) ? readFileSync(plist) : null;
  const active = loaded();
  const config = {
    Label: label,
    ProgramArguments: [process.execPath, join(checkout, "delivery/auto-release.mjs")],
    WorkingDirectory: checkout,
    RunAtLoad: true,
    StartInterval: 900,
    ProcessType: "Background",
    EnvironmentVariables: {
      HOME: home,
      PATH: path,
      GIT_TERMINAL_PROMPT: "0",
      GIT_SSH_COMMAND: "/usr/bin/ssh -o BatchMode=yes",
      WRANGLER_SEND_METRICS: "false",
    },
    StandardOutPath: log,
    StandardErrorPath: log,
    Umask: 0o077,
    ExitTimeOut: 45,
  };
  const xml = execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], {
    input: JSON.stringify(config),
  });
  try {
    git(
      "clone",
      "--quiet",
      "--no-local",
      "--depth=1",
      "--single-branch",
      "--branch",
      "main",
      root,
      source,
    );
    git("-C", source, "remote", "set-url", "origin", git("remote", "get-url", "origin"));
    if (releaseRevision(source, true) !== revision)
      throw Error("The source changed. Install again.");
    if (
      existsSync(checkout) &&
      (!existsSync(join(checkout, ".git")) ||
        git("-C", checkout, "status", "--porcelain", "--ignored"))
    )
      throw Error("Inspect changes in " + checkout + " before reinstalling.");
    stop();
    if (existsSync(checkout)) renameSync(checkout, prev);
    try {
      renameSync(source, checkout);
      writeFileSync(plist, xml, { mode: 0o600, flag: "wx" });
      launch("bootstrap", domain, plist);
    } catch (error) {
      if (existsSync(checkout)) renameSync(checkout, source);
      if (existsSync(prev)) renameSync(prev, checkout);
      if (existing) writeFileSync(plist, existing);
      else rmSync(plist, { force: true });
      if (active) launch("bootstrap", domain, plist);
      throw error;
    }
    if (existsSync(prev)) rmSync(prev, { recursive: true });
    console.log("Installed publisher", revision, "at", checkout);
  } finally {
    if (!existsSync(prev)) rmSync(stage, { recursive: true, force: true });
  }
}
switch (process.argv[2]) {
  case "install":
    await install();
    break;
  case "stop":
    stop();
    break;
  case "status":
    console.log({ loaded: loaded(), log, ...(existsSync(status) ? readJSON(status) : {}) });
    break;
  default:
    throw Error("Choose install, status or stop.");
}
