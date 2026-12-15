// A packaged installation, a signed local feed and a pretend desktop app in one temporary folder.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { companionReceipt } from "../scripts/companion.mjs";
import { companionPath, currentPath } from "../scripts/current.mjs";
import { overlayId, releasePath } from "../scripts/prebuilt.mjs";
import { hash, readJSON, repo, root, seal, writeJSON } from "../scripts/upstream-lib.mjs";
import { packCompanion } from "./current.mjs";
import { seal as sign } from "./feed.mjs";

const origin = "https://releases.invalid";
const tar = (archive, dir) =>
  execFileSync("tar", ["-czf", archive, "-C", dir, "."], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });

// Runs inside every process of the installation. Only this file knows about the pretend feed.
const preload = ({ feed, desktop }) => `
import fs from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const { existsSync, readFileSync, renameSync } = fs;
const { execFileSync } = childProcess;
const plist = /^\\/Applications\\/T3 Code/;
fs.existsSync = (path) =>
  plist.test(String(path)) ? String(path).includes("(Nightly)") : existsSync(path);
childProcess.execFileSync = (file, args, ...rest) =>
  file.endsWith("plutil") && plist.test(args.at(-1))
    ? readFileSync(${JSON.stringify(desktop)}, "utf8")
    : execFileSync(file, args, ...rest);
// Stops the process as a power cut would, just before the chosen move.
let moves = Number(process.env.TEST_STOP_AT_MOVE || 0);
if (moves)
  fs.renameSync = (from, to) => {
    const part = /\\/(?:Companion|Frontend|live)\\//;
    if ((part.test(from) || part.test(to)) && --moves === 0) process.kill(process.pid, "SIGKILL");
    return renameSync(from, to);
  };
syncBuiltinESMExports();
const real = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith(${JSON.stringify(origin)})) return real(url, init);
  const path = ${JSON.stringify(feed)} + new URL(url).pathname;
  return existsSync(path) ? new Response(readFileSync(path)) : new Response(null, { status: 404 });
};
`;

export function installation(t) {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "t3-current-")));
  const children = new Set();
  t.after(async () => {
    // A companion that restarted itself passes the signal on. A forced kill would orphan it.
    for (const child of children) child.kill("SIGTERM");
    await Promise.all([...children].map((child) => child.exited));
    rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const at = (...parts) => join(temp, ...parts);
  const source = at("source");
  const dir = at("T3 Studio/Studio");
  const feed = at("feed");
  const home = at("home");
  const desktop = at("desktop");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");

  const write = (path, text) => {
    mkdirSync(dirname(join(source, path)), { recursive: true });
    writeFileSync(join(source, path), text);
  };
  const skip = new Set(["node_modules", ".DS_Store"]);
  for (const name of ["host", "integration", "packaging", "scripts", "package.json", "README.md"])
    cpSync(join(root, name), join(source, name), {
      recursive: true,
      filter: (path) => !skip.has(basename(path)) && !path.endsWith(".test.mjs"),
    });
  writeFileSync(
    join(source, "integration/release-public.pem"),
    publicKey.export({ type: "spki", format: "pem" }),
  );
  write("docs/old.md", "old");
  write("plugins.json", '["demo"]');
  write("plugins/demo/web/dist/index.html", "demo 1");
  const manifest = {
    api: 2,
    id: "demo",
    name: "Demo",
    version: "1.0.0",
    engines: { t3Host: "^2.0.0" },
    trust: "web",
    web: { entry: "web/dist/index.html" },
    activationEvents: [],
    permissions: [],
    contributes: { views: [{ id: "demo.main", title: "Demo" }] },
  };
  write("plugins/demo/plugin.json", JSON.stringify(manifest));

  let revision = 0;
  let record = { format: 2, kind: "current", revision: 0, releases: [] };
  const put = (path, file) => {
    mkdirSync(dirname(join(feed, path)), { recursive: true });
    cpSync(file, join(feed, path));
  };
  const publishRecord = (next) => {
    record = next;
    const file = at("record.json");
    rmSync(file, { force: true });
    writeJSON(file, sign(record, privateKey, publicKey));
    put(currentPath, file);
  };
  function frontend(target, tag, commit, overlay) {
    mkdirSync(join(target, "assets"), { recursive: true });
    const text = tag + " " + overlay;
    writeFileSync(join(target, "index.html"), text);
    writeFileSync(join(target, "assets", overlay.slice(0, 8) + ".js"), text);
    seal(target, { repo, tag, commit }, overlay);
    return text;
  }
  // Packs the current source as the next commit, and publishes its frontend for one T3 version.
  function release(version, { builtAt = 1000 + ++revision } = {}) {
    const tag = "v" + version;
    const commit = "a".repeat(40);
    const build = at("build-" + builtAt + "-" + version);
    const archive = build + ".tgz";
    const packed = packCompanion({
      source,
      archive,
      revision: String(builtAt).padStart(40, "0"),
      builtAt,
    });
    const index = frontend(build, tag, commit, packed.overlay);
    const host = build + "-host.tgz";
    tar(host, build);
    const { overlay, companion } = packed;
    const meta = { sha256: hash(host), bytes: statSync(host).size };
    const common = { format: 2, kind: "host", protocol: 2, overlay, tag, commit };
    const manifest = build + ".json";
    writeJSON(manifest, sign({ ...common, ...meta }, privateKey, publicKey));
    put(releasePath(version, overlay) + "manifest.json", manifest);
    put(releasePath(version, overlay) + meta.sha256 + ".tgz", host);
    put(companionPath(companion.sha256), archive);
    const entry = { tag, commit, overlay, ...meta, companion };
    publishRecord({
      ...record,
      revision: record.revision + 1,
      releases: [entry, ...record.releases.filter((item) => item.tag !== tag)],
    });
    return { archive, entry, index, build };
  }

  // Unpacked by hand, with a frontend that lives behind a link like the packaged app's.
  function install({ archive, entry, build }) {
    mkdirSync(dir, { recursive: true });
    execFileSync("tar", ["-xzf", archive, "-C", dir]);
    const { tag, commit } = entry;
    rmSync(join(dir, "integration/upstream.json"));
    writeJSON(join(dir, "integration/upstream.json"), { repo, tag, commit });
    cpSync(build, at("live"), { recursive: true });
    execFileSync("ln", ["-s", at("live"), join(dir, "Frontend")]);
    mkdirSync(join(dir, "runtime"));
    writeFileSync(join(dir, "runtime/keep"), "runtime");
    mkdirSync(join(dir, "plugins/mine"));
    writeFileSync(join(dir, "plugins/mine/notes.txt"), "mine");
  }
  const enrolled = join(home, "Library/Application Support/T3 Extensions");
  mkdirSync(enrolled, { recursive: true });
  writeJSON(join(enrolled, "releases.json"), { origin, token: "a".repeat(64) });
  const hooks = at("hooks.mjs");
  writeFileSync(hooks, preload({ feed, desktop }));
  const env = (extra) => ({
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR,
    HOME: home,
    NODE_OPTIONS: "--import " + pathToFileURL(hooks).href,
    ...extra,
  });

  const connection = join(dir, "Frontend/studio-connect.json");
  const url = () => (existsSync(connection) ? readJSON(connection).url : null);
  async function until(check, what, ms = 40000) {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await check().catch?.(() => null);
      if (value) return value;
      if (Date.now() > deadline) assert.fail("Timed out waiting for " + what + "\n" + log.text);
      await delay(50);
    }
  }
  const log = { text: "" };
  function launch(extra) {
    const child = spawn(
      process.execPath,
      [
        "--experimental-strip-types",
        join(dir, "host/server.mjs"),
        at("library"),
        "--store",
        at("store"),
      ],
      { cwd: dir, env: env(extra), stdio: ["ignore", "pipe", "pipe"] },
    );
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => (log.text += chunk));
    children.add(child);
    child.exited = new Promise((done) =>
      child.once("exit", (code, signal) => done({ code, signal })),
    );
    child.exited.then(() => children.delete(child));
    return child;
  }
  async function call(route, body) {
    const response = await fetch(url() + route, {
      ...(body && { method: "POST", body: JSON.stringify(body) }),
    });
    const data = await response.json();
    if (!response.ok) throw Object.assign(Error(data.error), { status: response.status });
    return data;
  }
  return {
    at,
    call,
    children,
    dir,
    digest: () => hash(join(dir, companionReceipt)),
    feed,
    index: () => readFileSync(join(dir, "Frontend/index.html"), "utf8"),
    install,
    launch,
    log,
    manifest,
    pin: () => readJSON(join(dir, "integration/upstream.json")).tag,
    publishRecord,
    ready: (old) => until(async () => url() !== old && (await call("health")), "the companion"),
    record: () => record,
    release,
    run: (args, extra) =>
      new Promise((done) =>
        execFile(process.execPath, args, { cwd: dir, env: env(extra) }, (error, stdout, stderr) =>
          done({ ok: !error, signal: error?.signal, output: stdout + stderr }),
        ),
      ),
    setDesktop: (version) => writeFileSync(desktop, version),
    settled: () =>
      until(async () => {
        const state = await call("upstream");
        return state.phase === "idle" && state;
      }, "the updater"),
    source,
    overlay: () => overlayId(source),
    until,
    url,
    write,
  };
}
