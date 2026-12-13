// Fetch public HTTPS media only. Each redirect gets a fresh check and the socket
// connects to the exact IPv4 address checked here, even if DNS changes later.
import { lookup } from "node:dns/promises";
import { get } from "node:https";
import { BlockList, isIPv4 } from "node:net";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";

const reserved = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
])
  reserved.addSubnet(address, prefix);

export async function resolveMedia(value, resolve = lookup) {
  const url = URL.parse(value);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.hostname.startsWith("[")
  )
    throw Error("Use a direct public HTTPS video link.");
  const { address } = await resolve(url.hostname, { family: 4 });
  if (!isIPv4(address) || reserved.check(address))
    throw Error("Local and private network addresses are not supported.");
  return { url, address };
}
function request({ url, address }, signal) {
  return new Promise((accept, reject) => {
    const req = get(
      url,
      { agent: false, family: 4, signal, lookup: (_host, _opts, cb) => cb(null, address, 4) },
      accept,
    );
    req.on("error", reject);
    req.setTimeout(20000, () => req.destroy(Error("The video host timed out.")));
  });
}
export const maxSize = 512 * 1024 * 1024;
function tooLarge() {
  const error = Error("Choose a video smaller than 512 MiB.");
  error.status = 413;
  error.statusCode = 413;
  error.code = "TOO_LARGE";
  return error;
}
export async function copyVideo(stream, file, signal, limit = maxSize) {
  let total = 0;
  const bound = new Transform({
    transform(chunk, _, done) {
      total += chunk.length;
      if (total > limit) return done(tooLarge());
      done(null, chunk);
    },
  });
  await pipeline(stream, bound, createWriteStream(file, { flags: "wx", mode: 0o600 }), { signal });
  if (!total) throw Error("The video was empty.");
}
export async function download(value, file, signal, open = request, resolve = lookup) {
  let next = value;
  for (let hop = 0; hop < 5; hop++) {
    const endpoint = await resolveMedia(next, resolve);
    const stream = await open(endpoint, signal);
    if ([301, 302, 303, 307, 308].includes(stream.statusCode) && stream.headers.location) {
      stream.destroy();
      next = new URL(stream.headers.location, endpoint.url).href;
      continue;
    }
    if (
      stream.statusCode !== 200 ||
      /text\/|html|json|mpegurl/i.test(stream.headers["content-type"] || "")
    ) {
      stream.destroy();
      throw Error("Use a direct media URL. Web pages and playlists cannot be clipped.");
    }
    if (Number(stream.headers["content-length"]) > maxSize) {
      stream.destroy();
      throw tooLarge();
    }
    await copyVideo(stream, file, signal);
    return;
  }
  throw Error("Too many redirects.");
}
