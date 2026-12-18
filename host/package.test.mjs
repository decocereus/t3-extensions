import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  authenticateExtension,
  copyArchive,
  extractExtension,
  packExtension,
  signExtension,
  treeDigest,
} from "./package.mjs";
import { isRange, isVersion, parseManifest, readManifest, supportsHost } from "./registry.mjs";

const schema = JSON.parse(
  readFileSync(new URL("../packages/sdk/plugin.schema.json", import.meta.url), "utf8"),
);
const native = () => ({
  api: 2,
  id: "acme.notes",
  aliases: ["notes-old"],
  name: "Notes",
  version: "1.0.0",
  engines: { t3Host: "^2.0.0" },
  trust: "native",
  web: { entry: "web/dist/index.html" },
  main: "server/index.mjs",
  activationEvents: ["onView:acme.notes.main", "onCommand:acme.notes.count", "onMcp"],
  permissions: ["project.read", "mcp", "handoff.send:studio", "commands.execute:studio.open"],
  contributes: {
    views: [{ id: "acme.notes.main", title: "Notes" }],
    commands: [
      { id: "acme.notes.open", title: "Open", view: "acme.notes.main" },
      { id: "acme.notes.count", title: "Count" },
    ],
    mcp: { id: "acme.notes", title: "Notes", tools: "server/tools.json" },
  },
});
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "t3-pack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function write(dir, files) {
  for (const [path, data] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), data);
  }
}
function source(t) {
  const dir = join(temp(t), "notes");
  const tool = { name: "count", description: "Count", inputSchema: { type: "object" } };
  write(dir, {
    "plugin.json": JSON.stringify(native()),
    "web/dist/index.html": "<!doctype html>",
    "server/index.mjs": "export function open() {}",
    "server/tools.json": JSON.stringify([tool]),
    "shared/model.ts": "export const one = 1;",
    "README.md": "Notes",
  });
  return dir;
}

test("The manifest validator and the published schema agree on field names and patterns", () => {
  const parsed = parseManifest(native());
  assert.equal(parsed.contributes.views[0].order, 100);
  assert.deepEqual(parseManifest({ ...native(), $schema: "x" }), parsed);
  for (const name of ["clips", "studio"]) {
    const dir = fileURLToPath(new URL("../plugins/" + name, import.meta.url));
    assert.equal(readManifest(dir).id, name);
  }
  const { aliases: _aliases, ...rest } = native();
  assert.deepEqual(parseManifest(rest).aliases, []);
  const known = Object.keys(schema.properties).sort();
  assert.deepEqual(known, ["$schema", ...Object.keys(native())].sort());
  const version = new RegExp(schema.properties.version.pattern);
  const range = new RegExp(schema.properties.engines.properties.t3Host.pattern);
  for (const value of [
    "1.0.0",
    "0.0.1-rc.1+build.7",
    "1.0.0-0a",
    "01.0.0",
    "1.0",
    "1.0.0-01",
    "v1.0.0",
  ])
    assert.equal(version.test(value), isVersion(value), value);
  for (const value of ["2.0.0", "^2.3.4", "~2.0.0", "^1.0.0", "2.x", ">=2.0.0"])
    assert.equal(range.test(value), isRange(value), value);
  assert.ok(isVersion("1.0.0-rc.1+b") && !isVersion("1.0.0-01"));
});

test("Reject manifests that break identity, trust or ownership rules", () => {
  const invalid = [
    (m) => (m.api = 1),
    (m) => (m.id = "Acme"),
    (m) => (m.id = "a.b.c"),
    (m) => (m.extra = true),
    (m) => delete m.permissions,
    (m) => (m.name = " Notes"),
    (m) => (m.name = "a".repeat(65)),
    (m) => (m.name = "No\u0007tes"),
    (m) => (m.version = "1.0"),
    (m) => (m.engines = { t3Host: "^1.0.0" }),
    (m) => (m.engines.node = "26"),
    (m) => (m.trust = "web"),
    (m) => delete m.main,
    (m) => (m.main = "server/../evil.mjs"),
    (m) => (m.main = "/server/index.mjs"),
    (m) => (m.main = "server/%2e%2e/x.mjs"),
    (m) => (m.main = "server\\index.mjs"),
    (m) => (m.web.entry = "web/index.html"),
    (m) => (m.web.entry = "web/dist//index.html"),
    (m) => delete m.web,
    (m) => m.aliases.push("notes-old"),
    (m) => m.aliases.push("acme.notes"),
    (m) => m.permissions.push("mcp"),
    (m) => m.permissions.push("filesystem"),
    (m) => m.permissions.push("commands.execute:studio"),
    (m) => (m.permissions = ["project.read"]),
    (m) => m.activationEvents.push("onView:studio.main"),
    (m) => m.activationEvents.push("*"),
    (m) => (m.contributes.views[0].id = "studio.main"),
    (m) => m.contributes.views.push({ ...m.contributes.views[0] }),
    (m) => (m.contributes.commands[0].view = "studio.main"),
    (m) => (m.contributes.mcp.id = "studio"),
    (m) => (m.contributes.mcp.tools = "web/dist/tools.json"),
  ];
  for (const change of invalid) {
    const manifest = native();
    change(manifest);
    assert.throws(() => parseManifest(manifest), { code: "INVALID_MANIFEST" }, String(change));
  }
  const web = { ...native(), trust: "web", permissions: ["storage"], activationEvents: [] };
  delete web.main;
  web.contributes = { views: native().contributes.views };
  assert.equal(parseManifest(web).trust, "web");
  for (const permission of ["project.read", "network", "process.spawn", "mcp"])
    assert.throws(() => parseManifest({ ...web, permissions: [permission] }));
  assert.throws(() =>
    parseManifest({ ...web, contributes: { commands: [{ id: "acme.notes.a", title: "A" }] } }),
  );
  assert.deepEqual(
    ["2.0.0", "^2.0.0", "2.0.1", "^2.1.0"].map((range) => supportsHost(range, "2.0.0")),
    [true, true, false, false],
  );
  assert.ok(supportsHost("^2.1.9", "2.10.0"));
});

test("Packing is repeatable, skips development files and extracts with standard tar", async (t) => {
  const dir = source(t);
  const first = await packExtension(dir);
  const long = "web/dist/" + "a".repeat(90) + "/" + "b".repeat(90) + ".js";
  write(dir, {
    "web/index.tsx": "x",
    "web/dist/app.js.map": "x",
    "server/index.test.mjs": "x",
    "server/tests/a.mjs": "x",
    "server/.env": "SECRET=1",
    "server/node_modules/a/index.js": "x",
    "server/release.pem": "x",
    "Projects/a/project.json": "x",
    "package.json": "{}",
  });
  assert.deepEqual(await packExtension(dir), first);
  write(dir, { [long]: "long" });
  const archive = await packExtension(dir);
  const file = join(dir, "..", "notes.t3ext");
  writeFileSync(file, archive);
  const out = join(dir, "..", "out");
  mkdirSync(out);
  await extractExtension(file, out);
  assert.equal(readFileSync(join(out, long), "utf8"), "long");
  assert.deepEqual(readdirSync(out).sort(), [
    "README.md",
    "plugin.json",
    "server",
    "shared",
    "web",
  ]);
  assert.deepEqual(readdirSync(join(out, "server")).sort(), ["index.mjs", "tools.json"]);
  assert.equal(treeDigest(out), treeDigest(dir));
  const listing = execFileSync("tar", ["-tzf", file], { encoding: "utf8" }).trim().split("\n");
  assert.ok(listing.includes(long) && listing.includes("plugin.json"));
  const version = JSON.parse(
    gunzipSync(await packExtension(dir, { version: "1.0.0-dev.h1" }))
      .toString()
      .match(/\{\s+"api"[\s\S]+?\n\}/)[0],
  ).version;
  assert.equal(version, "1.0.0-dev.h1");
});

test("Packing refuses links and missing entry files", async (t) => {
  const dir = source(t);
  symlinkSync("/etc/hosts", join(dir, "shared/hosts"));
  assert.throws(() => packExtension(dir), /links/);
  rmSync(join(dir, "shared/hosts"));
  rmSync(join(dir, "server/index.mjs"));
  symlinkSync("tools.json", join(dir, "server/index.mjs"));
  assert.throws(() => packExtension(dir), /regular file/);
  rmSync(join(dir, "server"), { recursive: true });
  assert.throws(() => packExtension(dir), { code: "MISSING_FILE" });
});

// Builds one tar member so a test can break a single field.
function member(path, data = "", { type = "0", link = "", magic = "ustar\x0000", sum, size } = {}) {
  const body = Buffer.from(data);
  const block = Buffer.alloc(512);
  block.write(path, 0);
  block.write("0000644\0", 100);
  block.write("0000000\0", 108);
  block.write("0000000\0", 116);
  block.write((size ?? body.length).toString(8).padStart(11, "0") + "\0", 124);
  block.write("00000000000\0", 136);
  block.write("        ", 148);
  block.write(type, 156);
  block.write(link, 157);
  block.write(magic, 257, "latin1");
  const total = sum ?? block.reduce((value, byte) => value + byte, 0);
  block.write(total.toString(8).padStart(6, "0") + "\0 ", 148);
  return Buffer.concat([block, body, Buffer.alloc(-body.length & 511)]);
}
const ending = Buffer.alloc(1024);

test("Extraction refuses unsafe, colliding and malformed members", async (t) => {
  const dir = temp(t);
  let count = 0;
  async function extract(...parts) {
    return unpack(parts);
  }
  async function unpack(parts, limits) {
    const file = join(dir, ++count + ".t3ext");
    const out = join(dir, "out-" + count);
    writeFileSync(file, gzipSync(Buffer.concat(parts)));
    mkdirSync(out);
    await extractExtension(file, out, limits);
    return out;
  }
  const good = member("plugin.json", "{}");
  const out = await extract(
    member("web/", "", { type: "5" }),
    member("web/dist/a", "1"),
    good,
    ending,
  );
  assert.equal(readFileSync(join(out, "web/dist/a"), "utf8"), "1");
  const bad = {
    traversal: [member("server/../../evil", "x")],
    absolute: [member("/server/evil", "x")],
    backslash: [member("server\\evil", "x")],
    encoded: [member("server/%2e%2e/evil", "x")],
    drive: [member("C:/evil", "x")],
    empty: [member("server//evil", "x")],
    control: [member("server/a\nb", "x")],
    unexpected: [member("scripts/postinstall.mjs", "x")],
    "web source": [member("web/index.tsx", "x")],
    secret: [member("server/.env", "x")],
    modules: [member("server/node_modules/a.js", "x")],
    symlink: [member("server/a", "", { type: "2", link: "/etc/hosts" })],
    hardlink: [member("server/a", "", { type: "1", link: "plugin.json" })],
    device: [member("server/a", "", { type: "3" })],
    pax: [member("server/a", "x", { type: "x" })],
    gnu: [member("server/a", "x", { magic: "ustar  \0" })],
    "gnu long name": [member("server/a", "x", { type: "L" })],
    checksum: [member("server/a", "x", { sum: 1 })],
    duplicate: [member("server/a", "x"), member("server/a", "y")],
    case: [member("server/a", "x"), member("server/A", "y")],
    "directory case": [member("server/a/x", "x"), member("server/A/y", "y")],
    "file as directory": [member("server/a", "x"), member("server/a/b", "y")],
    unicode: [member("server/\u00e9", "x"), member("server/e\u0301", "y")],
    "large manifest": [member("plugin.json", "x".repeat(65 * 1024))],
  };
  for (const [name, parts] of Object.entries(bad))
    await assert.rejects(extract(...parts, ending), (error) => error.status >= 400, name);
  assert.equal(existsSync(join(dir, "evil")), false);
  await assert.rejects(extract(good), /truncated/);
  await assert.rejects(extract(member("server/a", "x", { size: 5000 })), /truncated/);
  await assert.rejects(extract(good, ending, good), /after its ending/);
  await assert.rejects(
    unpack([...Array.from({ length: 6 }, (_, i) => member("server/" + i, "")), ending], {
      maxMembers: 5,
    }),
    { status: 413 },
  );
  const file = join(dir, "plain");
  writeFileSync(file, "not gzip");
  await assert.rejects(extractExtension(file, join(dir, "out-1")), /gzip/);
});

test("A small archive cannot expand past the limit", async (t) => {
  const dir = temp(t);
  const size = 257 * 1024 * 1024;
  const file = join(dir, "bomb.t3ext");
  const out = join(dir, "out");
  mkdirSync(out);
  writeFileSync(file, gzipSync(member("server/zero", "", { size })));
  await assert.rejects(extractExtension(file, out), { status: 413 });
  assert.deepEqual(readdirSync(out), []);
  // Zero blocks after the ending count too.
  writeFileSync(file, gzipSync(Buffer.alloc(1024 * 1024)));
  await assert.rejects(extractExtension(file, out, { maxExpanded: 64 * 1024 }), { status: 413 });
});

test("A signature covers the exact release fields and bytes", async (t) => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const dir = source(t);
  const archive = await packExtension(dir);
  const envelope = signExtension(archive, readManifest(dir), privateKey);
  assert.deepEqual(Object.keys(envelope.release), [
    "format",
    "kind",
    "id",
    "version",
    "sha256",
    "bytes",
  ]);
  const { release } = envelope;
  const reordered = {
    ...envelope,
    release: Object.fromEntries(Object.entries(release).toReversed()),
  };
  assert.deepEqual(authenticateExtension(reordered, publicKey), release);
  for (const change of [{ version: "1.0.1" }, { bytes: 1 }, { extra: 1 }, { kind: "host" }])
    assert.throws(() =>
      authenticateExtension({ ...envelope, release: { ...release, ...change } }, publicKey),
    );
  assert.throws(() => authenticateExtension(envelope, generateKeyPairSync("ed25519").publicKey), {
    code: "INVALID_SIGNATURE",
  });
  const file = join(dir, "..", "a.t3ext");
  writeFileSync(file, archive);
  assert.deepEqual(await copyArchive(file, file + ".copy"), {
    sha256: createHash("sha256").update(archive).digest("hex"),
    bytes: archive.length,
  });
  assert.equal(release.sha256, createHash("sha256").update(archive).digest("hex"));
});
