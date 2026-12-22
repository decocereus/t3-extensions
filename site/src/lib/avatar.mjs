import { Buffer } from "node:buffer";

const maxBytes = 128 * 1024;
/** @typedef {import("./registry").RegistryListing["author"]} Author */

/** @param {string | undefined} url */
export function xProfile(url) {
  return url?.match(/^https:\/\/(?:www\.)?(?:twitter|x)\.com\/([a-z0-9_]{1,15})\/?(?:[?#].*)?$/i)?.[1];
}

/** @param {Author} author */
function sources({ url, handle, twitter }) {
  // Only extract account names. Never request an arbitrary URL from a manifest.
  const github = url?.match(/^https:\/\/(?:www\.)?github\.com\/([a-z0-9][a-z0-9-]{0,38})\/?(?:[?#].*)?$/i)?.[1];
  const login = github ?? handle.match(/^@([a-z0-9][a-z0-9-]{0,38})$/i)?.[1];
  const x = xProfile(url) ?? twitter?.match(/^@([a-z0-9_]{1,15})$/i)?.[1];
  const githubPhoto = login && `https://avatars.githubusercontent.com/${login}?s=96`;
  const xPhoto = x && `https://unavatar.io/x/${x}?fallback=false`;
  return github ? [githubPhoto, xPhoto] : [xPhoto, githubPhoto];
}

/** @param {string} url @param {typeof fetch} request */
async function fetchPhoto(url, request) {
  try {
    const response = await request(url, {
      headers: { accept: "image/jpeg,image/png,image/webp", "user-agent": "t3extensions-indexer/1.0" },
      signal: AbortSignal.timeout(12000),
      redirect: "error",
    });
    const type = response.headers.get("content-type")?.split(";")[0];
    if (!response.ok || !type || !["image/jpeg", "image/png", "image/webp"].includes(type)) return null;
    if (Number(response.headers.get("content-length")) > maxBytes) return null;
    const image = Buffer.from(await response.arrayBuffer());
    if (!image.length || image.length > maxBytes) return null;
    return `data:${type};base64,${image.toString("base64")}`;
  } catch {
    return null;
  }
}

// Share lookups across listings in one build. Visitors never contact the providers.
export function createAvatarLoader(request = fetch) {
  const cache = new Map();
  /** @param {Author} author */
  return async function avatarFor(author) {
    for (const url of sources(author)) {
      if (!url) continue;
      if (!cache.has(url)) cache.set(url, fetchPhoto(url, request));
      const photo = await cache.get(url);
      if (photo) return photo;
    }
    return null;
  };
}
