// Assemble only verified release files. Running installations also contain private state.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { verifyCompanion } from "../../scripts/companion.mjs";
import { verifyHost } from "../../scripts/upstream-lib.mjs";
const dir = resolve(process.argv[2]);
const output = resolve(process.argv[3]);
const receipt = verifyCompanion(dir);
verifyHost(join(dir, "Frontend"), receipt.overlay);
const files = [
  "companion-release.json",
  "integration/upstream.json",
  ...Object.keys(receipt.files),
  "Frontend/extensions-release.json",
  ...Object.keys(JSON.parse(readFileSync(join(dir, "Frontend/extensions-release.json"))).files).map(
    (p) => "Frontend/" + p,
  ),
];
function include(path) {
  if (lstatSync(join(dir, path)).isDirectory()) {
    for (const name of readdirSync(join(dir, path)))
      if (!name.startsWith(".")) include(join(path, name));
  } else files.push(path);
}
include("licenses");
include("runtime");
for (const path of files) {
  if (
    path.startsWith("/") ||
    path.startsWith("-") ||
    path.split("/").some((p) => p === ".." || !p) ||
    /[\r\n]|(?:^|\/)(?:studio-connect|connection|releases)\.json$/.test(path) ||
    !lstatSync(join(dir, path)).isFile()
  )
    throw Error("Unexpected package file: " + path);
}
execFileSync("/usr/bin/tar", ["-czf", output, "--null", "-T", "-"], {
  cwd: dir,
  input: files.join("\0") + "\0",
  env: { ...process.env, COPYFILE_DISABLE: "1" },
});
