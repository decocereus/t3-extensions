import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HostError } from "./errors.mjs";
import { isAlive } from "./store.mjs";

export function readJSON(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}
export function writePrivate(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

// A process ID can be reused after a crash or reboot. The start time tells them apart.
function startTime(pid) {
  try {
    const env = { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" };
    const options = { encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"], timeout: 5000 };
    return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], options).trim() || undefined;
  } catch {
    return undefined;
  }
}
function running({ pid, started }) {
  if (!isAlive(pid)) return false;
  const actual = started && startTime(pid);
  return !actual || actual === started;
}

// Only one companion may change a store. Returns a function that gives it up.
export function claimStore(storeDir) {
  const file = join(storeDir, "owner.json");
  const owner = { pid: process.pid, started: startTime(process.pid), token: randomUUID() };
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${owner.token}.tmp`;
  writeFileSync(temp, JSON.stringify(owner), { mode: 0o600, flag: "wx" });
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        linkSync(temp, file);
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      const other = readJSON(file);
      if (attempt > 10 || (other && running(other)))
        throw new HostError(409, "Another companion is using this extension store.", "STORE_OWNED");
      const stale = `${file}.${randomUUID()}.stale`;
      try {
        renameSync(file, stale);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        continue;
      }
      // Another companion may have claimed the store after we read the old record.
      if (readJSON(stale)?.token === other?.token) rmSync(stale);
      else renameSync(stale, file);
    }
  } finally {
    rmSync(temp, { force: true });
  }
  return () => {
    if (readJSON(file)?.token === owner.token) rmSync(file, { force: true });
  };
}
