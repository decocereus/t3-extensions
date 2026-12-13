// Test double for the private release Worker and its R2 bucket. Nothing leaves the process.
import { createHash, timingSafeEqual } from "node:crypto";
import worker from "./worker.mjs";

// Only the Workers runtime has this method.
crypto.subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(a, b);

export const origin = "https://releases.invalid";
export const tokens = { PUBLISH_TOKEN: "a".repeat(64), DOWNLOAD_TOKEN: "b".repeat(64) };

export function fakeRelease() {
  const objects = new Map();
  const digest = (name, bytes) => createHash(name).update(bytes).digest("hex");
  const meta = ({ bytes, etag }) => ({ size: bytes.length, etag, httpEtag: '"' + etag + '"' });
  const RELEASES = {
    async put(key, body, { onlyIf, sha256 } = {}) {
      const bytes = Buffer.from(await new Response(body).arrayBuffer());
      const old = objects.get(key);
      if (onlyIf?.etagDoesNotMatch === "*" && old) return null;
      if (onlyIf?.etagMatches && onlyIf.etagMatches !== old?.etag) return null;
      if (sha256 && digest("sha256", bytes) !== sha256) throw Error("checksum mismatch");
      const object = { bytes, etag: digest("md5", bytes) };
      objects.set(key, object);
      return meta(object);
    },
    async head(key) {
      return objects.has(key) ? meta(objects.get(key)) : null;
    },
    async get(key) {
      const object = objects.get(key);
      return object ? { ...meta(object), body: new Response(object.bytes).body } : null;
    },
  };
  const requests = [];
  const request = async (url, init = {}) => {
    requests.push((init.method ?? "GET") + " " + new URL(url).pathname);
    return worker.fetch(new Request(url, init), { RELEASES, ...tokens });
  };
  return { objects, request, requests };
}
