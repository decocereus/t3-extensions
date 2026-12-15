import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  address,
  fingerprint,
  installation,
  port,
  probe,
  serverKey,
  support,
} from "./frontend.mjs";

process.umask(0o077);
const label = "com.decocereus.t3extensions.frontend";
const domain = "gui/" + process.getuid();
const plist = join(homedir(), "Library/LaunchAgents", label + ".plist");
const service = join(support, "frontend.mjs");
const bin = join(installation, "runtime/node");
const frontend = join(installation, "Frontend");
const local = (file) => JSON.parse(readFileSync(file, "utf8"));
const fromPackage = (path) => import(pathToFileURL(join(installation, path)).href);
const launch = (...args) => spawnSync("/bin/launchctl", args, { encoding: "utf8" });
const loaded = () => launch("print", domain + "/" + label).status === 0;
const write = (path, bytes) => {
  const temp = path + "." + process.pid;
  writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
  renameSync(temp, path);
};

async function startServer(repair) {
  const key = serverKey(support);
  const source = readFileSync(new URL("frontend.mjs", import.meta.url));
  const same = existsSync(service) && source.equals(readFileSync(service));
  if (existsSync(plist)) {
    const previous = JSON.parse(
      execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist]),
    );
    if (previous.Label !== label || previous.ProgramArguments?.[1] !== service)
      throw Error("Another app owns the frontend login item.");
  } else if (loaded()) throw Error("An unrecognized frontend login item is running.");
  if (!repair && same && loaded() && (await probe(key).catch(() => false))) return;
  if (loaded()) {
    launch("bootout", domain + "/" + label);
    for (let i = 0; i < 50 && loaded(); i++) await delay(100);
    if (loaded()) throw Error("The previous frontend service is still stopping.");
  }
  mkdirSync(join(homedir(), "Library/LaunchAgents"), { recursive: true });
  write(service, source);
  const config = {
    Label: label,
    ProgramArguments: [bin, service],
    WorkingDirectory: support,
    EnvironmentVariables: { HOME: homedir() },
    Umask: 0o077,
    RunAtLoad: true,
    KeepAlive: { SuccessfulExit: false },
    ThrottleInterval: 15,
    StandardErrorPath: join(support, "frontend.log"),
  };
  write(
    plist,
    execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], {
      input: JSON.stringify(config),
    }),
  );
  if (launch("bootstrap", domain, plist).status !== 0)
    throw Error("Could not start the frontend login item.");
  for (let i = 0; i < 30; i++) {
    if (await probe(key).catch(() => false)) return;
    await delay(150);
  }
  launch("bootout", domain + "/" + label);
  throw Error(
    "No verified frontend answered on port " +
      port +
      ". Close other servers on this port or use the folder.",
  );
}

function endpoint() {
  const { url } = local(join(frontend, "studio-connect.json"));
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/$/.test(url))
    throw Error("Invalid companion connection.");
  return url;
}
async function request(action, body) {
  const r = await fetch(endpoint() + "upstream" + (action ? "/" + action : ""), {
    ...(action && { method: "POST", body: JSON.stringify(body ?? {}) }),
    redirect: "error",
    signal: AbortSignal.timeout(action === "check" ? 30000 : 6500),
  });
  const result = await r.json();
  if (!r.ok) throw Error(result.error || "The companion could not complete that request.");
  return result;
}

async function run(action) {
  const { verifyHost, installedVersion } = await fromPackage("scripts/upstream-lib.mjs");
  const { verifyCompanion } = await fromPackage("scripts/companion.mjs");
  const meta = verifyCompanion(installation);
  const version = installedVersion();
  const active = verifyHost(frontend, meta.overlay).tag.slice(1);
  const start = () => {
    const result = spawnSync(join(installation, "Start Studio.command"), [], {
      cwd: installation,
      timeout: 35000,
      encoding: "utf8",
    });
    if (result.status !== 0)
      throw Error(result.stderr?.trim().split("\n").at(-1) || "Could not start the companion.");
  };
  if (action === "start" || action === "repair") {
    // Do not change a running companion's library or interrupt a user's work.
    if (!(await request().catch(() => null))) start();
    await startServer(action === "repair");
  }
  let state = await request();
  if (action === "check") state = await request("check");
  if (action === "prepare" || action === "apply") {
    if (state.processing || state.phase !== "idle") throw Error("Wait for active jobs to finish.");
    const before = endpoint();
    if (
      action === "apply" &&
      (!state.build || state.ready !== "v" + version || process.argv[3] !== state.build)
    )
      throw Error("The prepared release changed. Check again.");
    state = await request(action, { version, ...(action === "apply" && { build: state.build }) });
    const restart = state.restarting;
    for (let i = 0; i < 600; i++) {
      await delay(1000);
      try {
        if (restart && endpoint() === before) continue;
        state = await request();
      } catch (e) {
        if (restart && i < 90) continue;
        throw e;
      }
      if (state.phase === "idle") break;
    }
    if (state.error) throw Error(state.error);
    if (state.phase !== "idle") throw Error("The update is still in progress. Check again later.");
    if (action === "apply") return run("start");
  }
  const ready = state.ready === "v" + version && state.build;
  const update = state.updates?.releases[version];
  const count = state.updates?.extensions?.length ?? 0;
  const enrolled = existsSync(join(support, "releases.json"));
  const verified = await probe(serverKey(support)).catch(() => false);
  if (!verified) throw Error("The frontend service is offline. Restart it from Recovery.");
  const mismatch = active !== version;
  let note = enrolled
    ? "No newer release offered."
    : "Local installation. No private update feed configured.";
  if (state.updates?.checking) note = "Checking for updates…";
  if (state.updates?.error) note = "Update check failed. Try again later.";
  if (count) note = count + " extension update" + (count === 1 ? "" : "s") + " available in T3.";
  if (update) note = "A compatible Tools update is available.";
  if (mismatch)
    note = "This frontend targets " + active + ". Prepare a matching build before switching.";
  if (update?.kind === "manual") note = "This update needs a newer installation package.";
  if (ready) note = "Update ready. Save your work before restarting.";
  return {
    address,
    version,
    fingerprint: fingerprint(serverKey(support)),
    compatible: !mismatch,
    note,
    build: ready || null,
    canPrepare: !ready && update?.kind !== "manual" && !!(update || mismatch),
  };
}

run(process.argv[2])
  .then((result) => console.log(JSON.stringify(result)))
  .catch((error) => {
    console.log(
      JSON.stringify({
        error: String(error.message)
          .replace(/https?:\/\/\S+|[a-f0-9]{60,}/gi, "[private]")
          .slice(-240),
      }),
    );
    process.exitCode = 1;
  });
