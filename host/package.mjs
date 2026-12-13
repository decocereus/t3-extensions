import { createHash, sign, verify } from "node:crypto";
import {
  closeSync,
  constants,
  createReadStream,
  createWriteStream,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createGunzip, gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import {
  ExtensionError,
  MAX_MANIFEST,
  isId,
  isSafePath,
  isVersion,
  readManifest,
  validateFiles,
} from "./registry.mjs";

export const MAX_ARCHIVE = 95_000_000;
export const MAX_EXPANDED = 256 * 1024 * 1024;
export const MAX_MEMBERS = 4096;
export const MAX_ENVELOPE = 8192;
const BLOCK = 512;

const invalid = (message) => new ExtensionError(message, "INVALID_PACKAGE");
const tooLarge = (message) => new ExtensionError(message, "TOO_LARGE", 413);
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const digest = (data) => createHash("sha256").update(data).digest("hex");

const ROOT_FILES = new Set(["plugin.json", "README.md", "LICENSE"]);
const inside = (path) => /^(?:web\/dist|server|shared)\//.test(path);
// Development files and secrets never belong in a package.
function excluded(path) {
  if (
    /(?:^|\/)(?:\.[^/]*|node_modules|studio-connect\.json)(?:\/|$)/.test(path) ||
    /\.(?:map|pem|key|p12|pfx|log|tsbuildinfo|t3ext)$/i.test(path)
  )
    return true;
  return (
    !path.startsWith("web/") &&
    /(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.(?:test|spec)\.[^./]+$/i.test(path)
  );
}
const allowed = (path) => (ROOT_FILES.has(path) || inside(path)) && !excluded(path);
const allowedDirectory = (path) => (path === "web" || inside(path + "/")) && !excluded(path);

// Tracks every ancestor so that "Web/a" and "web/b" collide on all platforms.
function members(limit = MAX_MEMBERS) {
  const known = new Map();
  let count = 0;
  return (path, type) => {
    if (++count > limit) throw tooLarge(`The package has more than ${limit} members.`);
    const parts = path.split("/");
    for (let index = 1; index <= parts.length; index++) {
      const value = parts.slice(0, index).join("/");
      const last = index === parts.length;
      const kind = last ? type : "directory";
      const key = value.normalize("NFC").toLowerCase();
      const old = known.get(key);
      if (old && (old.value !== value || old.kind !== kind || (last && old.explicit)))
        throw invalid("Package paths collide: " + value);
      known.set(key, { value, kind, explicit: last || old?.explicit === true });
    }
  };
}

function readRegular(path) {
  const file = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!fstatSync(file).isFile()) throw invalid("Packages can only contain regular files.");
    return readFileSync(file);
  } finally {
    closeSync(file);
  }
}

// Lists the files a package would contain, in archive order.
function collect(dir) {
  const files = [];
  let total = 0;
  function walk(path) {
    for (const name of readdirSync(join(dir, path))) {
      const next = path ? path + "/" + name : name;
      if (!path && !["web", "server", "shared"].includes(name) && !ROOT_FILES.has(name)) continue;
      if ((path === "web" && name !== "dist") || excluded(next)) continue;
      const stat = lstatSync(join(dir, next));
      if (stat.isDirectory() && !ROOT_FILES.has(next)) walk(next);
      else if (stat.isFile()) {
        if (!allowed(next) || !isSafePath(next)) throw invalid("Unexpected package path: " + next);
        total += stat.size;
        if (total > MAX_EXPANDED) throw tooLarge("The package expands beyond 256 MiB.");
        files.push(next);
      } else throw invalid("Packages cannot contain links or special files: " + next);
    }
  }
  walk("");
  files.sort(compare);
  const add = members();
  for (const path of files) add(path, "file");
  return files;
}

function header(path, size) {
  const block = Buffer.alloc(BLOCK);
  const name = Buffer.from(path);
  let cut = 0;
  if (name.length > 100) {
    cut = name.indexOf(0x2f, name.length - 101);
    if (cut < 1 || cut > 155) throw invalid("Package path is too long: " + path);
    name.copy(block, 345, 0, cut);
    cut++;
  }
  name.copy(block, 0, cut);
  const octal = (value, offset, length) =>
    block.write(value.toString(8).padStart(length - 1, "0") + "\0", offset, "latin1");
  octal(0o644, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  block.write("0", 156, "latin1");
  block.write("ustar\x0000", 257, "latin1");
  octal(0, 329, 8);
  octal(0, 337, 8);
  block.fill(0x20, 148, 156);
  const sum = block.reduce((total, byte) => total + byte, 0);
  block.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "latin1");
  return block;
}

function* tar(dir, paths, replace = () => undefined) {
  let total = BLOCK * 2;
  for (const path of paths) {
    const data = replace(path) ?? readRegular(join(dir, path));
    const padding = -data.length & (BLOCK - 1);
    total += BLOCK + data.length + padding;
    if (total > MAX_EXPANDED) throw tooLarge("The package expands beyond 256 MiB.");
    yield header(path, data.length);
    yield data;
    yield Buffer.alloc(padding);
  }
  yield Buffer.alloc(BLOCK * 2);
}

// Identifies package contents regardless of compression.
export function treeDigest(source) {
  const dir = realpathSync(source);
  const hash = createHash("sha256");
  for (const part of tar(dir, collect(dir))) hash.update(part);
  return hash.digest("hex");
}

export function packExtension(source, { version } = {}) {
  const dir = realpathSync(source);
  const manifest = readManifest(dir);
  validateFiles(dir, manifest);
  const paths = collect(dir);
  for (const path of [manifest.web?.entry, manifest.main, manifest.contributes.mcp?.tools])
    if (path && !paths.includes(path))
      throw invalid("Packages exclude this declared file: " + path);
  let metadata;
  if (version !== undefined) {
    if (!isVersion(version)) throw invalid("Invalid package version.");
    const data = JSON.parse(readRegular(join(dir, "plugin.json")).toString("utf8"));
    metadata = Buffer.from(JSON.stringify({ ...data, version }, null, 2) + "\n");
    if (metadata.length > MAX_MANIFEST) throw tooLarge("plugin.json is larger than 64 KiB.");
  }
  const replace = (path) => (path === "plugin.json" ? metadata : undefined);
  const archive = gzipSync(Buffer.concat([...tar(dir, paths, replace)]), { level: 9 });
  // Byte 9 names the operating system. Clear it so all platforms agree.
  archive[9] = 255;
  if (archive.length > MAX_ARCHIVE) throw tooLarge("The package is larger than 95 MB.");
  return archive;
}

const RELEASE = ["format", "kind", "id", "version", "sha256", "bytes"];
// Rebuilding the payload fixes the field order the signature covers.
function canonical(release) {
  if (
    !release ||
    typeof release !== "object" ||
    Object.keys(release).length !== RELEASE.length ||
    !RELEASE.every((key) => Object.hasOwn(release, key)) ||
    release.format !== 2 ||
    release.kind !== "extension" ||
    !isId(release.id) ||
    !isVersion(release.version) ||
    typeof release.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(release.sha256) ||
    !Number.isSafeInteger(release.bytes) ||
    release.bytes <= 0 ||
    release.bytes > MAX_ARCHIVE
  )
    throw invalid("Invalid extension release.");
  return Object.fromEntries(RELEASE.map((key) => [key, release[key]]));
}
export function checkSignature(payload, signature, key) {
  if (typeof signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) return false;
  return verify(null, Buffer.from(JSON.stringify(payload)), key, Buffer.from(signature, "base64"));
}
export function signExtension(archive, { id, version }, key) {
  const release = canonical({
    format: 2,
    kind: "extension",
    id,
    version,
    sha256: digest(archive),
    bytes: archive.length,
  });
  const signature = sign(null, Buffer.from(JSON.stringify(release)), key).toString("base64");
  return { release, signature };
}
export function authenticateExtension(envelope, key) {
  if (!envelope || Object.keys(envelope).sort().join() !== "release,signature")
    throw invalid("Invalid extension signature.");
  const release = canonical(envelope.release);
  if (!checkSignature(release, envelope.signature, key))
    throw new ExtensionError("Invalid extension signature.", "INVALID_SIGNATURE");
  return release;
}

function regular(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) throw new ExtensionError("The package does not exist.", "MISSING_FILE", 404);
  if (!stat.isFile()) throw invalid("Choose a regular .t3ext file.");
  return stat;
}

// Copies the archive while hashing it, so verification and extraction see the same bytes.
export async function copyArchive(file, destination) {
  if (regular(file).size > MAX_ARCHIVE) throw tooLarge("The package is larger than 95 MB.");
  const hash = createHash("sha256");
  let bytes = 0;
  await pipeline(
    createReadStream(file),
    async function* (source) {
      for await (const chunk of source) {
        bytes += chunk.length;
        if (bytes > MAX_ARCHIVE) throw tooLarge("The package is larger than 95 MB.");
        hash.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(destination, { flags: "wx", mode: 0o600 }),
  );
  return { sha256: hash.digest("hex"), bytes };
}

export function readEnvelope(file) {
  const path = file + ".sig.json";
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > MAX_ENVELOPE)
    throw invalid("Invalid extension signature file.");
  try {
    return JSON.parse(readRegular(path).toString("utf8"));
  } catch {
    throw invalid("Invalid extension signature file.");
  }
}

function number(block, offset, length) {
  const text = block.toString("latin1", offset, offset + length);
  if (!/^[0-7]+[\0 ]*$/.test(text)) throw invalid("The package has an invalid tar header.");
  return Number.parseInt(text, 8);
}
function text(block, offset, length) {
  const field = block.subarray(offset, offset + length);
  const end = field.indexOf(0);
  const value = end < 0 ? field : field.subarray(0, end);
  if (end >= 0 && field.subarray(end).some(Boolean))
    throw invalid("The package has an invalid tar header.");
  const result = value.toString("utf8");
  if (!Buffer.from(result).equals(value)) throw invalid("Package paths must use UTF-8.");
  return result;
}
function parseHeader(block) {
  const sum = block.reduce(
    (total, byte, index) => total + (index >= 148 && index < 156 ? 0x20 : byte),
    0,
  );
  if (number(block, 148, 8) !== sum) throw invalid("The package has an invalid checksum.");
  if (block.toString("latin1", 257, 265) !== "ustar\x0000")
    throw invalid("The package must use the POSIX ustar format.");
  const kind = block[156];
  if (kind !== 0 && kind !== 0x30 && kind !== 0x35)
    throw invalid("Packages can only contain regular files and directories.");
  if (text(block, 157, 100)) throw invalid("Packages cannot contain links.");
  const type = kind === 0x35 ? "directory" : "file";
  const prefix = text(block, 345, 155);
  let path = (prefix && prefix + "/") + text(block, 0, 100);
  if (type === "directory") path = path.replace(/\/$/, "");
  if (!isSafePath(path)) throw invalid("The package contains an unsafe path.");
  if (!(type === "file" ? allowed : allowedDirectory)(path))
    throw invalid("The package contains an unexpected path: " + path);
  const size = number(block, 124, 12);
  if (type === "directory" && size) throw invalid("The package has an invalid directory.");
  if (path === "plugin.json" && size > MAX_MANIFEST)
    throw tooLarge("plugin.json is larger than 64 KiB.");
  return { path, type, size };
}

// Extracts into an existing empty directory. Verify the archive digest first.
export async function extractExtension(
  file,
  destination,
  { maxMembers = MAX_MEMBERS, maxExpanded = MAX_EXPANDED } = {},
) {
  const add = members(maxMembers);
  const input = createReadStream(file);
  const gunzip = createGunzip();
  input.on("error", (error) => gunzip.destroy(error));
  input.pipe(gunzip);
  let expanded = 0;
  let declared = 0;
  let pending = Buffer.alloc(0);
  const chunks = gunzip[Symbol.asyncIterator]();
  async function next() {
    const { value, done } = await chunks.next();
    if (done) return null;
    expanded += value.length;
    if (expanded > maxExpanded) throw tooLarge("The package expands beyond 256 MiB.");
    return value;
  }
  async function* take(size) {
    while (size) {
      if (!pending.length) {
        pending = await next();
        if (!pending) throw invalid("The package is truncated.");
      }
      const part = pending.subarray(0, size);
      pending = pending.subarray(part.length);
      size -= part.length;
      yield part;
    }
  }
  async function block() {
    const parts = [];
    for await (const part of take(BLOCK)) parts.push(part);
    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
  }
  try {
    for (;;) {
      const head = await block();
      if (!head.some(Boolean)) {
        if ((await block()).some(Boolean)) throw invalid("The package has an invalid ending.");
        for (let rest = pending; rest; rest = await next())
          if (rest.some(Boolean)) throw invalid("The package has data after its ending.");
        break;
      }
      const { path, type, size } = parseHeader(head);
      add(path, type);
      declared += size;
      if (declared > maxExpanded) throw tooLarge("The package expands beyond 256 MiB.");
      const target = join(destination, ...path.split("/"));
      if (type === "directory") {
        await mkdir(target, { recursive: true, mode: 0o755 });
        continue;
      }
      await mkdir(dirname(target), { recursive: true, mode: 0o755 });
      const output = await open(target, "wx", 0o644);
      try {
        for await (const part of take(size)) await output.writeFile(part);
      } finally {
        await output.close();
      }
      for await (const part of take(-size & (BLOCK - 1)))
        if (part.some(Boolean)) throw invalid("The package has invalid padding.");
    }
  } catch (error) {
    if (String(error.code).startsWith("Z_"))
      throw invalid("The package is not a valid gzip archive.");
    throw error;
  } finally {
    input.destroy();
    gunzip.destroy();
  }
}
