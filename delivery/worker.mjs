// A private bucket with no listing or deletion API. Publish immutable archives before the index.
const route =
  /^\/v1\/[a-f0-9]{64}\/\d+\.\d+\.\d+(?:-[a-zA-Z0-9]+(?:[.-][a-zA-Z0-9]+)*)?\/(manifest\.json|[a-f0-9]{64}\.tgz)$/;
function authorized(header, secret) {
  if (!secret || !header) return false;
  const encoder = new TextEncoder();
  const a = encoder.encode(header),
    b = encoder.encode("Bearer " + secret);
  return a.length === b.length && crypto.subtle.timingSafeEqual(a, b);
}
export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const match = route.exec(pathname);
    const auth = request.headers.get("authorization");
    const publisher = authorized(auth, env.PUBLISH_TOKEN);
    if (!publisher && !authorized(auth, env.DOWNLOAD_TOKEN))
      return new Response(null, { status: 401 });
    if (!match) return new Response(null, { status: 404 });
    const key = pathname.slice(1);
    const index = match[1] === "manifest.json";
    if (request.method === "PUT") {
      if (!publisher) return new Response(null, { status: 403 });
      const size = Number(request.headers.get("content-length"));
      if (!Number.isSafeInteger(size) || size < 1 || size > (index ? 8192 : 95000000))
        return new Response(null, { status: 413 });
      const saved = await env.RELEASES.put(key, request.body, {
        onlyIf: { etagDoesNotMatch: "*" },
        ...(!index ? { sha256: match[1].slice(0, 64) } : {}),
      });
      return new Response(null, { status: saved ? 201 : index ? 409 : 200 });
    }
    if (request.method !== "GET") return new Response(null, { status: 405 });
    const object = await env.RELEASES.get(key);
    if (!object) return new Response(null, { status: 404 });
    return new Response(object.body, {
      headers: {
        "Content-Length": String(object.size),
        "Content-Type": index ? "application/json" : "application/gzip",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  },
};
