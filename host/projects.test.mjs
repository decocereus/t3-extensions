import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, readdir, writeFile, symlink, mkdir, cp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { start } from "./server.mjs";
import { registry, root } from "./registry.mjs";
import { libraryAt } from "./projects.mjs";

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), "t3-folders-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("An ordinary folder is a project without being a repo. A tool starts only when opened.", async (t) => {
  const dir = await temp(t);
  const path = join(dir, "My video folder");
  const file = join(dir, "connect.json");
  const opened = [];
  const plugins = new Map(
    ["notes", "review"].map((id) => [
      id,
      {
        open: ({ project }) => {
          opened.push(id + "/" + project.name);
          return { handle: ({ reply }) => reply({ id, project: project.id }) };
        },
      },
    ]),
  );
  const server = start(path, file, undefined, plugins);
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const { url } = JSON.parse(await readFile(file, "utf8"));
  const lib = await (await fetch(url + "projects")).json();
  assert.deepEqual(lib.plugins, ["notes", "review"]);
  assert.deepEqual(await readdir(path), []);
  const make = () =>
    fetch(url + "projects", { method: "POST", body: JSON.stringify({ name: "Launch" }) });
  const created = await (await make()).json();
  assert.equal((await make()).status, 400);
  assert.deepEqual(opened, []);
  assert.deepEqual(await readdir(created.path), ["project.json"]);
  assert.equal((await fetch(url + "plugins/studio/state")).status, 404);
  assert.equal((await fetch(url + "project/missing/plugins/review/state")).status, 400);
  for (const id of ["notes", "review", "notes"]) {
    const next = await (
      await fetch(url + "project/" + created.id + "/plugins/" + id + "/state")
    ).json();
    assert.deepEqual(next, { id, project: created.id });
  }
  assert.deepEqual(opened, ["notes/Launch", "review/Launch"]);
  assert.equal(
    libraryAt(path)
      .entries()
      .find((item) => item.name === "Launch").id,
    created.id,
  );
  assert.deepEqual(await readdir(created.path), ["project.json"]);
});
test("A library never follows a Projects symlink or accepts a path as a name", async (t) => {
  const dir = await temp(t),
    lib = libraryAt(join(dir, "one"));
  assert.throws(() => lib.createProject({ name: "../outside" }));
  await mkdir(join(dir, "two"));
  await symlink(join(dir, "two"), join(dir, "one", "Projects"));
  assert.throws(() => lib.createProject({ name: "outside" }));
  assert.deepEqual(await readdir(join(dir, "two")), []);
});
test("Install pinned local Git plugins disabled, reject duplicate installation and validate the enabled set", async (t) => {
  const dir = await temp(t);
  assert.throws(() => registry(["studio", "studio"]));
  assert.throws(() => registry(["../studio"]));
  assert.deepEqual(registry([]), []);
  const fixture = join(dir, "checkout");
  await mkdir(fixture);
  for (const file of [
    "host/registry.mjs",
    "host/package.mjs",
    "host/catalog.mjs",
    "host/store.mjs",
    "host/lifecycle.mjs",
    "scripts/ext.mjs",
    "scripts/ext-init.mjs",
    "scripts/plugins.mjs",
    "plugins/notes",
  ])
    await cp(join(root, file), join(fixture, file), { recursive: true });
  await writeFile(join(fixture, "plugins.json"), "[]");
  const plugin = join(dir, "scratch");
  await mkdir(join(plugin, "web"), { recursive: true });
  await mkdir(join(plugin, "server"));
  await writeFile(
    join(plugin, "plugin.json"),
    JSON.stringify({ id: "scratch", name: "Scratch", api: 1, version: "1.0.0" }),
  );
  for (const name of ["web/index.tsx", "server/index.mjs"])
    await writeFile(join(plugin, name), 'throw Error("installer must not execute me")');
  const git = (...args) => execFileSync("git", args, { cwd: plugin, encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  );
  const sha = git("rev-parse", "HEAD");
  const cli = (...args) =>
    execFileSync(process.execPath, ["scripts/plugins.mjs", ...args], {
      cwd: fixture,
      encoding: "utf8",
      stdio: "pipe",
      env: { ...process.env, T3_EXTENSIONS_STORE: join(dir, "store") },
    });
  assert.throws(() => cli("install", plugin, "main"));
  cli("install", plugin, sha);
  assert.match(cli("list"), /disabled\s+scratch/);
  assert.throws(() => cli("install", plugin, sha));
  assert.throws(() => cli("enable", "scratch"), /Approve this version first/);
  cli("enable", "scratch", "--allow-native");
  assert.match(cli("list"), /enabled\s+scratch/);
  // Approval covers these exact files.
  await writeFile(join(fixture, "plugins/scratch/server/index.mjs"), "export const changed = 1");
  assert.match(cli("list"), /disabled\s+scratch[\s\S]*scratch: This extension changed/);
  cli("enable", "scratch", "--allow-native");
  cli("disable", "scratch");
  assert.match(cli("list"), /disabled\s+scratch/);
});
