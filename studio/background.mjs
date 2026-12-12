import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";

const home = NodeOS.homedir();
const root = NodeURL.fileURLToPath(new URL("../", import.meta.url));
const server = NodePath.join(root, "studio", "server.mjs");
const bundled = NodeFS.existsSync(NodePath.join(root, "runtime", "node"));
const frontend = NodePath.join(root, bundled ? "Frontend" : "apps/web/dist");
const connection = NodePath.join(frontend, "studio-connect.json");
const suffix = NodeCrypto.createHash("sha256").update(root).digest("hex").slice(0, 12);
const label = "local.t3-studio.companion." + suffix;
const domain = "gui/" + process.getuid();
const target = domain + "/" + label;
const folder = NodePath.join(home, "Library", "LaunchAgents");
const plist = NodePath.join(folder, label + ".plist");
const logs = NodePath.join(home, "Library", "Logs", "T3 Studio");
const log = NodePath.join(logs, label + ".log");
const run = (...args) => NodeChildProcess.spawnSync("/bin/launchctl", args, { encoding: "utf8" });
const loaded = () => run("print", target).status === 0;

function registration() {
  if (!NodeFS.existsSync(plist)) return null;
  const data = JSON.parse(
    NodeChildProcess.execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist], {
      encoding: "utf8",
    }),
  );
  if (data.Label !== label || data.ProgramArguments?.at(-2) !== server) {
    throw Error("A different launch agent owns " + plist + ". Nothing was changed.");
  }
  return data;
}

async function state() {
  if (!NodeFS.existsSync(connection)) return null;
  const { url } = JSON.parse(NodeFS.readFileSync(connection, "utf8"));
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/$/.test(url))
    throw Error("Invalid Studio connection file.");
  try {
    const response = await fetch(url + "state", {
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok)
      throw Error("Studio is running but the project needs attention. Check Studio in T3.");
    return await response.json();
  } catch (error) {
    if (error.cause?.code === "ECONNREFUSED") return null;
    throw error;
  }
}

async function stop() {
  if (!registration()) {
    if (loaded())
      throw Error("A service exists without its Studio registration. Nothing was changed.");
    console.log("Studio background startup is already off.");
    return;
  }
  if (loaded()) {
    const live = await state().catch(() => null);
    if (
      live?.processing ||
      live?.output?.stage === "rendering" ||
      ["submitting", "waiting", "preparing"].includes(live?.job?.status)
    ) {
      throw Error(
        "Studio is processing a video. Finish or cancel the job in Studio before stopping.",
      );
    }
    const result = run("bootout", target);
    if (result.status !== 0 && loaded())
      throw Error(result.stderr.trim() || "Could not stop Studio.");
    for (let i = 0; i < 80 && loaded(); i++) await NodeTimersPromises.setTimeout(100);
    if (loaded()) throw Error("Studio is still stopping. Try again shortly.");
  }
  NodeFS.unlinkSync(plist);
  console.log("Studio stopped. Login startup is off. Your project is unchanged.");
}

async function start(project) {
  const existing = registration();
  const live = await state();
  if (live || loaded()) {
    if (!existing || !loaded())
      throw Error(
        "The old Terminal companion is still running. Stop it once with Control-C, then start Studio again.",
      );
    if (existing.ProgramArguments.at(-1) !== project || (live && live.path !== project)) {
      throw Error("Another project is running. Use Stop Studio.command before changing projects.");
    }
    if (live) {
      console.log("Studio is already running in the background. You can close this window.");
      return;
    }
    throw Error("The companion is starting. Check " + log + " if it stays offline.");
  }
  NodeFS.mkdirSync(folder, { recursive: true, mode: 0o700 });
  NodeFS.mkdirSync(logs, { recursive: true, mode: 0o700 });
  const paths = [
    NodePath.dirname(process.execPath),
    NodePath.join(home, ".local/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  const config = {
    Label: label,
    ProgramArguments: [process.execPath, "--experimental-strip-types", server, project],
    WorkingDirectory: root,
    EnvironmentVariables: { HOME: home, PATH: paths.join(":") },
    RunAtLoad: true,
    KeepAlive: { SuccessfulExit: false },
    ThrottleInterval: 15,
    StandardOutPath: log,
    StandardErrorPath: log,
    Umask: 0o077,
  };
  const xml = NodeChildProcess.execFileSync(
    "/usr/bin/plutil",
    ["-convert", "xml1", "-o", "-", "-"],
    { input: JSON.stringify(config) },
  );
  const previous = existing && NodeFS.readFileSync(plist);
  const temp = plist + "." + process.pid;
  NodeFS.writeFileSync(temp, xml, { mode: 0o600, flag: "wx" });
  NodeFS.renameSync(temp, plist);
  let bootstrapped = false;
  try {
    const result = run("bootstrap", domain, plist);
    if (result.status !== 0) throw Error(result.stderr.trim() || "Could not load Studio.");
    bootstrapped = true;
    for (let i = 0; i < 120; i++) {
      await NodeTimersPromises.setTimeout(150);
      const ready = await state();
      if (ready?.path === project && loaded()) {
        console.log(
          "Studio is running in the background and will start at login. You can close this window.\nProject: " +
            project +
            "\nFrontend: " +
            frontend +
            "\nUse Stop Studio.command to stop it and turn off login startup.",
        );
        return;
      }
    }
    throw Error("Studio did not become ready. Check " + log);
  } catch (error) {
    if (bootstrapped) run("bootout", target);
    if (previous) NodeFS.writeFileSync(plist, previous, { mode: 0o600 });
    else NodeFS.rmSync(plist, { force: true });
    throw error;
  }
}

try {
  if (process.argv[2] === "stop") await stop();
  else if (process.argv[2] === "start")
    await start(NodePath.resolve(process.argv[3] || NodePath.join(home, "Movies", "T3 Studio")));
  else throw Error("Expected start or stop.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
