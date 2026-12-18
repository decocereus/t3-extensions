// Opt-in desktop smoke test. Runs the built extensions inside a stock Electron with temporary data only.
//   node scripts/smoke-electron.mjs --electron PATH [--keep] [--timeout SECONDS]
// PATH is a stock Electron binary, Electron.app or electron-v*.zip. Build the plugins first with
// npm run extensions:build. Exit codes: 0 passed, 1 a check failed, 2 the test could not start.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values: options } = parseArgs({
  options: {
    electron: { type: "string", default: process.env.T3_SMOKE_ELECTRON },
    nightly: { type: "string", default: "/Applications/T3 Code (Nightly).app" },
    timeout: { type: "string", default: "150" },
    keep: { type: "boolean", default: false },
  },
});

const userHome = homedir();
const bundleId = "dev.t3-extensions.smoke";

// The test could not start, as opposed to a check that failed. Exits with code 2.
class Blocked extends Error {}

function electronBinary(work) {
  if (!options.electron) throw new Blocked("Pass --electron with a stock Electron binary or zip.");
  const mac = process.platform === "darwin";
  const target = join(work, "electron");
  let path = realpathSync(options.electron);
  if (path.endsWith(".zip")) {
    mkdirSync(target);
    if (mac) execFileSync("ditto", ["-x", "-k", path, target]);
    else execFileSync("unzip", ["-q", path, "-d", target]);
    path = join(target, mac ? "Electron.app" : "electron");
  }
  if (mac) path = path.replace(/\/Contents\/MacOS\/[^/]+$/, "");
  // A packaged app ignores our entry point and would open the user's real profile.
  const resources = mac ? join(path, "Contents/Resources") : join(dirname(path), "resources");
  if (existsSync(join(resources, "app.asar")) || existsSync(join(resources, "app")))
    throw new Blocked("Use a stock Electron build, not a packaged application.");
  if (!mac) return path;

  // macOS keeps preferences by bundle ID, outside the profile. A private copy with its own ID
  // leaves the settings shared by every development Electron on this Mac alone.
  const copy = join(target, "Electron.app");
  if (path !== copy) {
    mkdirSync(target);
    execFileSync("cp", ["-Rc", path, copy]);
  }
  const plist = join(copy, "Contents/Info.plist");
  execFileSync("plutil", ["-replace", "CFBundleIdentifier", "-string", bundleId, plist]);
  execFileSync("codesign", ["--force", "--sign", "-", copy], { stdio: "pipe" });
  return join(copy, "Contents/MacOS/Electron");
}

function forgetPreferences() {
  if (process.platform !== "darwin") return;
  // Through the preferences daemon, which would otherwise write its cached copy back.
  spawnSync("defaults", ["delete", bundleId], { stdio: "ignore" });
  rmSync(join(userHome, "Library/Preferences", bundleId + ".plist"), { force: true });
}

function nightlyElectron() {
  const plist = join(
    options.nightly,
    "Contents/Frameworks/Electron Framework.framework/Resources/Info.plist",
  );
  if (!existsSync(plist)) return null;
  return execFileSync("plutil", ["-extract", "CFBundleVersion", "raw", plist], {
    encoding: "utf8",
  }).trim();
}

function fixture(path, seconds, tone) {
  execFileSync("ffmpeg", [
    "-nostdin",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=s=640x360:d=${seconds}:r=30`,
    "-f",
    "lavfi",
    "-i",
    `sine=f=${tone}:d=${seconds}`,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    path,
  ]);
}

async function companion(work, frontend) {
  for (const id of ["clips", "studio"])
    if (!existsSync(join(root, "plugins", id, "web/dist/index.html")))
      throw new Blocked(`plugins/${id}/web/dist is missing. Run npm run extensions:build.`);
  const { start } = await import("../host/server.mjs");
  const connection = join(frontend, "studio-connect.json");
  const server = start(join(work, "library"), connection, undefined, undefined, undefined, {
    storeDir: join(work, "store"),
    root,
  });
  for (let i = 0; i < 600 && !existsSync(connection); i++) await delay(25);
  if (!existsSync(connection)) throw Error("The companion did not start within 15 seconds.");
  return { server, url: JSON.parse(readFileSync(connection, "utf8")).url };
}

async function control(base, route, data) {
  const response = await fetch(
    base + route,
    data === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
        },
  );
  const body = await response.json();
  if (!response.ok) throw Error(`${route} returned ${response.status}: ${body.error}`);
  return body;
}

async function runElectron(binary, config, work) {
  const env = { ...process.env, T3_SMOKE_CONFIG: JSON.stringify(config) };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const child = spawn(
    binary,
    [
      "--user-data-dir=" + join(work, "profile"),
      "--use-mock-keychain",
      "--mute-audio",
      join(root, "scripts/smoke-electron-main.cjs"),
    ],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  const exited = once(child, "exit");
  // Ending Electron lets an interrupted run continue to the cleanup below.
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => child.kill("SIGKILL"));
  const results = [];
  let finished = false;
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-4000)));
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (!line.startsWith("SMOKE ")) return;
    const event = JSON.parse(line.slice(6));
    if (event.done) finished = true;
    else {
      results.push(event);
      console.log(event.status.toUpperCase().padEnd(5), event.name);
      if (event.detail) console.log("      " + event.detail);
    }
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), Number(options.timeout) * 1000);
  await exited;
  clearTimeout(timer);
  if (!finished) {
    results.push({ status: "fail" });
    console.log("FAIL  Electron stopped before finishing\n      " + stderr.trim());
  }
  return results;
}

const work = realpathSync(mkdtempSync(join(tmpdir(), "t3smoke-")));
// Worker sockets, the extension store and homedir() lookups all stay inside the temporary directory.
process.env.TMPDIR = work;
process.env.HOME = join(work, "home");
mkdirSync(process.env.HOME);
let running;
try {
  const binary = electronBinary(work);
  const frontend = join(work, "frontend");
  mkdirSync(frontend);
  cpSync(join(root, "scripts/smoke-electron-page.html"), join(frontend, "index.html"));
  cpSync(join(root, "scripts/smoke-electron-page.js"), join(frontend, "host.js"));
  // These modules import only types, so removing the annotations is the whole build.
  for (const name of ["api", "bridge", "theme"]) {
    const source = readFileSync(join(root, "host/web", name + ".ts"), "utf8");
    writeFileSync(join(frontend, name + ".js"), stripTypeScriptTypes(source));
  }
  const media = { clips: join(work, "clips source.mp4"), studio: join(work, "studio source.mp4") };
  fixture(media.clips, 4, 440);
  fixture(media.studio, 3, 660);

  running = await companion(work, frontend);
  const base = running.url;
  const { extensions } = await control(base, "extensions");
  for (const id of ["clips", "studio"]) {
    const summary = extensions.find((item) => item.id === id);
    if (!summary) throw Error(`The companion does not list ${id}.`);
    if (!summary.enabled || !summary.nativeApproved)
      await control(base, `extensions/${id}/enable`, { allowNative: true, digest: summary.digest });
  }
  const project = await control(base, "projects", { name: "Smoke" });
  const results = await runElectron(
    binary,
    { frontend, work, media, base, project, nightly: nightlyElectron() },
    work,
  );
  const failed = results.filter((item) => item.status === "fail").length;
  const passed = results.filter((item) => item.status === "pass").length;
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed || !passed) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Blocked ? "BLOCKED " + error.message : error);
  process.exitCode = error instanceof Blocked ? 2 : 1;
} finally {
  if (running) {
    const closed = once(running.server, "close");
    running.server.close();
    running.server.closeAllConnections();
    await Promise.race([closed, delay(5000)]);
  }
  forgetPreferences();
  if (options.keep) console.log("Kept", work);
  else rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  // Workers that outlive the companion must not keep this process alive.
  process.exit();
}
