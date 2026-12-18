// A private bucket with no listing or deletion API. Publish immutable archives before the index.
const t3 = String.raw`\d+\.\d+\.\d+(?:-[a-zA-Z0-9]+(?:[.-][a-zA-Z0-9]+)*)?`;
const id = String.raw`[a-z][a-z0-9-]{0,47}(?:\.[a-z][a-z0-9-]{0,47})?`;
const number = String.raw`(?:0|[1-9]\d*)`;
const semver = String.raw`${number}\.${number}\.${number}(?:-[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?`;
const digest = "[a-f0-9]{64}";
const route = (path) => new RegExp("^" + path + "$");
const routes = [
  {
    pattern: route(String.raw`/v1/${digest}/${t3}/(?<file>manifest\.json|${digest}\.tgz)`),
  },
  {
    pattern: route(
      String.raw`/v2/hosts/(?<overlay>${digest})/(?<version>${t3})/(?<file>manifest\.json|${digest}\.tgz)`,
    ),
    extension: ".tgz",
    matches: (release, { overlay, version }) =>
      release.kind === "host" && release.overlay === overlay && release.tag === "v" + version,
  },
  {
    pattern: route(
      String.raw`/v2/extensions/(?<id>${id})/(?<version>${semver})/(?<file>manifest\.json|${digest}\.t3ext)`,
    ),
    extension: ".t3ext",
    matches: (release, { id, version }) =>
      release.kind === "extension" && release.id === id && release.version === version,
  },
  // Named only by the signed current record, which is uploaded after the archive.
  { pattern: route(String.raw`/v2/companions/(?<file>${digest}\.tgz)`) },
  { pattern: route(String.raw`/v2/(?:catalog|current)/(?<file>index\.json)`), index: true },
];
const empty = (status) => new Response(null, { status });
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function authorized(header, secret) {
  if (!secret || !header) return false;
  const a = encoder.encode(header),
    b = encoder.encode("Bearer " + secret);
  return a.length === b.length && crypto.subtle.timingSafeEqual(a, b);
}

// Returns an R2 condition, or null when the publisher did not say which index it read.
function indexCondition(headers) {
  const match = headers.get("if-match");
  if (match !== null) {
    const etag = /^(?:W\/)?"([^"*]{1,128})"$/.exec(match)?.[1];
    return etag ? { etagMatches: etag } : null;
  }
  return headers.get("if-none-match") === "*" ? { etagDoesNotMatch: "*" } : null;
}

// Clients check signatures. This stops a manifest from naming a missing or mismatched archive.
async function manifestStatus(bytes, size, { matches, extension }, params, key, bucket) {
  if (bytes.byteLength !== size) return 400;
  let release;
  try {
    ({ release } = JSON.parse(decoder.decode(bytes)));
  } catch {
    return 400;
  }
  if (release?.format !== 2 || !matches(release, params) || !/^[a-f0-9]{64}$/.test(release.sha256))
    return 400;
  const archive = await bucket.head(
    key.slice(0, -"manifest.json".length) + release.sha256 + extension,
  );
  return archive?.size === release.bytes ? 0 : 409;
}

async function put(request, bucket, key, target, params) {
  const json = params.file.endsWith(".json");
  const size = Number(request.headers.get("content-length"));
  const limit = target.index ? 1024 * 1024 : json ? 8192 : 95_000_000;
  if (!Number.isSafeInteger(size) || size < 1 || size > limit) return empty(413);
  if (target.index) {
    const onlyIf = indexCondition(request.headers);
    if (!onlyIf) return empty(428);
    const saved = await bucket.put(key, request.body, { onlyIf });
    return empty(saved ? 200 : 412);
  }
  let body = request.body;
  if (json && target.matches) {
    body = await request.arrayBuffer();
    const status = await manifestStatus(body, size, target, params, key, bucket);
    if (status) return empty(status);
  }
  const saved = await bucket.put(key, body, {
    onlyIf: { etagDoesNotMatch: "*" },
    ...(!json ? { sha256: params.file.slice(0, 64) } : {}),
  });
  return empty(saved ? 201 : json ? 409 : 200);
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const auth = request.headers.get("authorization");
    const publisher = authorized(auth, env.PUBLISH_TOKEN);
    if (!publisher && !authorized(auth, env.DOWNLOAD_TOKEN)) return empty(401);
    let params;
    const target = routes.find(({ pattern }) => (params = pattern.exec(pathname)?.groups));
    if (!target) return empty(404);
    const key = pathname.slice(1);
    if (request.method === "PUT")
      return publisher ? put(request, env.RELEASES, key, target, params) : empty(403);
    const head = request.method === "HEAD";
    if (!head && request.method !== "GET") return empty(405);
    const object = await (head ? env.RELEASES.head(key) : env.RELEASES.get(key));
    if (!object) return empty(404);
    return new Response(head ? null : object.body, {
      headers: {
        "Content-Length": String(object.size),
        "Content-Type": params.file.endsWith(".json") ? "application/json" : "application/gzip",
        // Compression in transit would weaken the ETag used to update an index.
        "Cache-Control": "private, no-store, no-transform",
        ETag: object.httpEtag,
        "X-Content-Type-Options": "nosniff",
      },
    });
  },
};
