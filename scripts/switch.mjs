// Moves companion files between an installation, a staged release and a backup.
// This file uses only Node built-ins. An update leaves a copy in .updates/recover.mjs, so an
// interrupted switch can be undone even when the installed files cannot start.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

function move(from, to) {
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  renameSync(from, to);
}

// A unit is a whole folder or root file. `had` and `has` say which side owned it before the switch.
export function moveIn({ root, staged, backup, units }) {
  for (const { name, had, has } of units) {
    if (had) move(join(root, name), join(backup, name));
    if (has) move(join(staged, name), join(root, name));
  }
}

// Safe after any interruption, and safe to repeat.
export function moveBack({ root, staged, backup, units }) {
  for (const { name, had, has } of units.toReversed()) {
    const live = join(root, name);
    const old = join(backup, name);
    const next = join(staged, name);
    const moved = had ? existsSync(old) : has && !existsSync(next);
    if (!moved) continue;
    if (has && existsSync(live) && !existsSync(next)) move(live, next);
    if (had) move(old, live);
  }
}

const id = /^(?:stage|backup)-[a-zA-Z0-9]{6}$/;
export function switchPaths(root, { name, backup, units }) {
  if (![name, backup].every((value) => id.test(value))) throw Error("Invalid update journal.");
  const at = (folder) => join(root, ".updates", folder, "Companion");
  return { root, staged: at(name), backup: at(backup), units };
}

function main() {
  const root = join(dirname(realpathSync(fileURLToPath(import.meta.url))), "..");
  const file = join(root, ".updates/switch.json");
  if (!existsSync(file)) return console.log("No interrupted Tools update.");
  if (existsSync(join(root, "Frontend/studio-connect.json")))
    throw Error("Stop the companion before you undo its update.");
  moveBack(switchPaths(root, JSON.parse(readFileSync(file, "utf8"))));
  // The restored release puts its own frontend back and clears the journal.
  const { status } = spawnSync(process.execPath, [join(root, "scripts/upstream.mjs"), "recover"], {
    cwd: root,
    stdio: "inherit",
  });
  process.exitCode = status ?? 1;
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
