import { createReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, extname, join, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { HostError } from "./errors.mjs";

export const MAX_UPLOAD = 536870912;
export const MAX_FRAME = 20000000;

const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const resource = new RegExp(
  `^(?:media/${uuid}/(?:preview\\.mp4|strip\\.jpg)` +
    `|timeline-image/${uuid}/(?:wave|[0-9]{1,12})` +
    `|video/${uuid}/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\\.mp4)$`,
);
const types = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};
const missing = () => new HostError(404, "Not found.");

export const isResource = (route) => typeof route === "string" && resource.test(route);

function decoded(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HostError(400, "Invalid upload route.");
  }
}

// Returns the byte limit for a route that accepts a streamed body, or null for any other route.
export function uploadLimit(route) {
  if (route === "frame") return MAX_FRAME;
  const match = /^(import|upload)\/([^/?#\\\s]{1,4096})$/.exec(String(route));
  if (!match) return null;
  const value = decoded(match[2]);
  if (match[1] === "import") {
    if (value.length > 200 || /[\x00-\x1f\x7f]/.test(value))
      throw new HostError(400, "Choose a shorter file name.");
    return MAX_UPLOAD;
  }
  let settings;
  try {
    settings = JSON.parse(value);
  } catch {
    settings = null;
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings))
    throw new HostError(400, "Invalid upload settings.");
  return MAX_UPLOAD;
}

export function mediaType(value) {
  const type = String(value ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (!type) return "application/octet-stream";
  if (type.length > 100 || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(type))
    throw new HostError(400, "Invalid content type.");
  return type;
}

export function uploadGrant({ route, size, contentType }) {
  const limit = uploadLimit(route);
  if (limit === null) throw new HostError(400, "This route does not accept uploads.");
  if (!Number.isSafeInteger(size) || size < 1) throw new HostError(400, "Choose a file to upload.");
  if (size > limit) throw new HostError(413, "This file is too large.");
  const type = mediaType(contentType);
  if (route === "frame" && !["image/jpeg", "image/png", "image/webp"].includes(type))
    throw new HostError(400, "Choose a PNG, JPEG or WebP under 20 MB.");
  return { route, size, contentType: type };
}

// Returns null for no range, false for one that cannot be served, otherwise inclusive bounds.
export function parseRange(header, size) {
  if (header === undefined) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match || (!match[1] && !match[2])) return false;
  const first = Number(match[1]);
  const last = Number(match[2]);
  if (!match[1])
    return last > 0 && size > 0 ? { start: Math.max(0, size - last), end: size - 1 } : false;
  if (first >= size || (match[2] && last < first)) return false;
  return { start: first, end: match[2] ? Math.min(last, size - 1) : size - 1 };
}

export function contentPolicy(origin, token) {
  const base = `${origin}/s/${token}/`;
  return [
    "default-src 'none'",
    `script-src ${base}web/`,
    `style-src 'unsafe-inline' ${base}web/`,
    `img-src data: blob: ${base}`,
    `media-src blob: ${base}resource/`,
    `font-src ${base}web/`,
    `connect-src ${base}resource/ ${base}upload/`,
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "frame-ancestors t3code://app t3code-dev://app",
    "sandbox allow-scripts",
  ].join("; ");
}

async function assetPath(dir, entry, parts) {
  const baseDir = join(dir, dirname(entry));
  let path = baseDir;
  if (!parts.length) throw missing();
  let lastInfo = null;
  for (const part of parts) {
    let name;
    try {
      name = decodeURIComponent(part);
    } catch {
      throw missing();
    }
    if (!name || name === "." || name === ".." || /[\\/%\x00-\x1f\x7f]/.test(name)) throw missing();
    path = join(path, name);
    const info = await lstat(path).catch(() => null);
    if (!info || info.isSymbolicLink()) throw missing();
    lastInfo = info;
  }
  const type = types[extname(basename(path)).toLowerCase()];
  if (!lastInfo?.isFile() || !type) throw missing();
  const [root, actual] = await Promise.all([
    realpath(baseDir).catch(() => null),
    realpath(path).catch(() => null),
  ]);
  if (!root || !actual?.startsWith(root + sep)) throw missing();
  return { path: actual, size: lastInfo.size, type };
}

export async function serveAsset({ dir, entry, parts, req, res, signal }) {
  const { path, size, type } = await assetPath(dir, entry, parts);
  const range = parseRange(req.headers.range, size);
  res.setHeader("Accept-Ranges", "bytes");
  if (type !== "text/html; charset=utf-8") res.setHeader("Cache-Control", "private, max-age=3600");
  if (range === false) {
    res.setHeader("Content-Range", "bytes */" + size);
    throw new HostError(416, "This byte range is not available.");
  }
  const { start, end } = range ?? { start: 0, end: size - 1 };
  if (range) res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
  res.writeHead(range ? 206 : 200, { "Content-Type": type, "Content-Length": end - start + 1 });
  if (req.method === "HEAD" || !size) return res.end();
  await pipeline(createReadStream(path, { start, end }), res, { signal });
}

// Counts bytes without trusting Content-Length. The source stays open so the caller can reply.
export async function* counted(source, limit, size) {
  let total = 0;
  for await (const chunk of source.iterator({ destroyOnReturn: false })) {
    total += chunk.length;
    if (total > (size ?? limit)) throw new HostError(413, "This upload is larger than allowed.");
    yield chunk;
  }
  if (size !== undefined && total !== size)
    throw new HostError(400, "The upload ended before the file was complete.");
}
