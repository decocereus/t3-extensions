// T3 desktop's signed devProxy protocol, served from the managed build on this Mac.
import { execFile } from "node:child_process";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

export const port = 5733;
export const address = "http://t3extensions.localhost:" + port;
export const support = join(homedir(), "Library/Application Support/T3 Extensions");
export const installation = join(homedir(), "Applications/T3 Studio/Studio");
const header = "x-t3code-desktop-frontend";
const proofHeader = "x-t3code-frontend-proof";
const keyHeader = "x-t3code-frontend-key";
const watch = "/@t3code/desktop-frontend";
const challenge = () => randomBytes(16).toString("hex");
const proof = (nonce, id, url, status, type, digest) =>
  Buffer.from(JSON.stringify(["t3code-frontend-v1", nonce, id, url, status, type, digest]));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const encodedKey = (key) =>
  createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64url");
export const fingerprint = (key) => digest(encodedKey(key)).slice(0, 24).match(/.{4}/g).join(" ");
const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".glb": "model/gltf-binary",
  ".webmanifest": "application/manifest+json",
  ".mp3": "audio/mpeg",
};

export function serverKey(dir) {
  const file = join(dir, "frontend-key.pem");
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = generateKeyPairSync("ml-dsa-44").privateKey;
    writeFileSync(file, key.export({ type: "pkcs8", format: "pem" }), { flag: "wx", mode: 0o600 });
  }
  return createPrivateKey(readFileSync(file));
}

// The challenge authenticates the server only. Keep the local bearer URL private to this
// account, including on a shared Mac. Fail closed if the client socket cannot be identified.
export async function sameUser(socket) {
  const { remotePort, localPort } = socket;
  const { stdout } = await promisify(execFile)(
    "/usr/sbin/lsof",
    ["-nP", "-a", "-u", String(process.getuid()), "-iTCP:" + remotePort, "-Fn"],
    { timeout: 2500 },
  );
  const host = socket.localAddress === "::1" ? "[::1]" : "127.0.0.1";
  return stdout.split("\n").includes("n" + host + ":" + remotePort + "->" + host + ":" + localPort);
}

export function frontendServer({ directory, key, authorize = sameUser }) {
  const publicKey = encodedKey(key);
  const receipt = join(directory, "extensions-release.json");
  const clients = new Set();
  let id = challenge();
  let manifest, index;
  function refresh() {
    // The updater installs index.html last. Wait until the pair matches before reconnecting.
    const data = readFileSync(receipt);
    const next = digest(data);
    if (next === index) return;
    const { files } = JSON.parse(data);
    if (
      !files?.["index.html"] ||
      digest(readFileSync(join(directory, "index.html"))) !== files["index.html"]
    )
      throw Error("Incomplete frontend");
    manifest = files;
    index = next;
    id = challenge();
    for (const stream of clients) stream.end();
  }
  refresh();
  const server = createServer(async (req, res) => {
    const nonce = req.headers[header];
    const deny = (status = 403) => res.writeHead(status, { "Cache-Control": "no-store" }).end();
    if (
      req.method !== "GET" ||
      req.headers.origin !== undefined ||
      !["127.0.0.1", "localhost", "t3extensions.localhost"].some(
        (h) => req.headers.host === h + ":" + req.socket.localPort,
      ) ||
      typeof nonce !== "string" ||
      !/^[0-9a-f]{32}$/.test(nonce)
    )
      return deny();
    try {
      const instance = id;
      res.setHeader(header, instance);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (req.url === watch) {
        res.setHeader(keyHeader, publicKey);
        res.setHeader(proofHeader, sign(null, proof(nonce, instance), key).toString("base64url"));
        res.writeHead(200, { "Content-Type": "text/plain" });
        clients.add(res);
        res.on("close", () => clients.delete(res));
        res.write("\n");
        return;
      }
      const path = req.url.split("?")[0];
      const name = path === "/" ? "index.html" : decodeURIComponent(path.slice(1));
      const reply = (status, bytes, type) => {
        const signed = proof(nonce, instance, req.url, status, type, digest(bytes));
        res.setHeader(proofHeader, sign(null, signed, key).toString("base64url"));
        res.writeHead(status, { "Content-Type": type, "Content-Length": bytes.length });
        res.end(bytes);
      };
      if (
        !path.startsWith("/") ||
        name.includes("\\") ||
        name.split("/").some((p) => !p || p === "." || p === "..")
      )
        return deny();
      const file = join(directory, name);
      if (name === "studio-connect.json") {
        if (!(await authorize(req.socket)) || realpathSync(file) !== file) return deny();
        const { url } = JSON.parse(await readFile(file, "utf8"));
        if (!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/$/.test(url)) return deny();
        return reply(200, Buffer.from(JSON.stringify({ url })), "application/json");
      }
      if (!Object.hasOwn(manifest, name)) return reply(404, Buffer.alloc(0), "text/plain");
      if (realpathSync(file) !== file) return deny();
      const bytes = await readFile(file);
      if (bytes.length > 64 * 1024 * 1024 || digest(bytes) !== manifest[name]) return deny(503);
      reply(200, bytes, types[extname(name)] ?? "application/octet-stream");
    } catch {
      deny(503);
    }
  });
  const timer = setInterval(() => {
    try {
      refresh();
    } catch {
      /* Retry after the updater finishes copying files. */
    }
    for (const stream of clients) stream.write("\n");
  }, 5000);
  timer.unref();
  server.once("close", () => clearInterval(timer));
  return server;
}

// Confirm that our service, rather than another listener on the same port, answered.
export async function probe(key, target = port) {
  const nonce = challenge();
  const response = await fetch("http://127.0.0.1:" + target + watch, {
    headers: { [header]: nonce },
    signal: AbortSignal.timeout(2400),
    redirect: "error",
  });
  await response.body?.cancel();
  const id = response.headers.get(header);
  return (
    response.ok &&
    !!id &&
    response.headers.get(keyHeader) === encodedKey(key) &&
    verify(
      null,
      proof(nonce, id),
      createPublicKey(key),
      Buffer.from(response.headers.get(proofHeader) ?? "", "base64url"),
    )
  );
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.umask(0o077);
  const options = {
    directory: realpathSync(join(installation, "Frontend")),
    key: serverKey(support),
  };
  // The branded localhost address resolves to both loopback families. Only advertise
  // readiness on IPv4 once we own IPv6 too.
  frontendServer(options).listen({ port, host: "::1", ipv6Only: true }, () => {
    frontendServer(options).listen(port, "127.0.0.1");
  });
}
