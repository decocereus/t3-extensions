// Signed local frontend server speaking T3 Code desktop's t3code-frontend-v1 protocol.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeHTTP from "node:http";
import * as NodePath from "node:path";

const DESKTOP_HEADER = "x-t3code-desktop-frontend";
const PROOF_HEADER = "x-t3code-frontend-proof";
const KEY_HEADER = "x-t3code-frontend-key";
const WATCH_PATH = "/@t3code/desktop-frontend";
const HEARTBEAT_MS = 10_000;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".webmanifest": "application/manifest+json",
};

const sha256 = (bytes) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

function encodePublicKey(privateKey) {
  return NodeCrypto.createPublicKey(privateKey)
    .export({ format: "der", type: "spki" })
    .toString("base64url");
}

export function keyFingerprint(privateKey) {
  const digest = sha256(encodePublicKey(privateKey));
  return digest.slice(0, 24).match(/.{4}/g).join(" ");
}

export function loadOrCreateKey(keysDir) {
  const file = NodePath.join(keysDir, "frontend-key.pem");
  if (!NodeFS.existsSync(file)) {
    NodeFS.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
    const { privateKey } = NodeCrypto.generateKeyPairSync("ml-dsa-44");
    NodeFS.writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), {
      flag: "wx",
      mode: 0o600,
    });
  }
  return NodeCrypto.createPrivateKey(NodeFS.readFileSync(file));
}

function buildProof(nonce, instance, url, status, type, digest) {
  return Buffer.from(
    JSON.stringify(["t3code-frontend-v1", nonce, instance, url, status, type, digest]),
  );
}

export function createSignedFrontendServer({ directory, key }) {
  const publicKey = encodePublicKey(key);
  const clients = new Set();
  let instance = NodeCrypto.randomBytes(16).toString("hex");
  let lastIndexHash = null;

  function checkForReload() {
    const indexPath = NodePath.join(directory, "index.html");
    if (!NodeFS.existsSync(indexPath)) return;
    const nextHash = sha256(NodeFS.readFileSync(indexPath));
    if (lastIndexHash === null) {
      lastIndexHash = nextHash;
      return;
    }
    if (nextHash !== lastIndexHash) {
      lastIndexHash = nextHash;
      instance = NodeCrypto.randomBytes(16).toString("hex");
      for (const stream of clients) stream.end();
      clients.clear();
    }
  }
  checkForReload();

  const server = NodeHTTP.createServer(async (req, res) => {
    const deny = (status = 403) => res.writeHead(status, { "Cache-Control": "no-store" }).end();
    const nonce = req.headers[DESKTOP_HEADER];
    const localPort = req.socket.localPort;
    const allowedHosts = new Set([
      `127.0.0.1:${localPort}`,
      `localhost:${localPort}`,
      `t3extensions.localhost:${localPort}`,
    ]);
    if (
      req.method !== "GET" ||
      req.headers.origin !== undefined ||
      !allowedHosts.has(req.headers.host ?? "") ||
      typeof nonce !== "string" ||
      !/^[0-9a-f]{32}$/.test(nonce)
    ) {
      return deny();
    }

    try {
      const currentInstance = instance;
      res.setHeader(DESKTOP_HEADER, currentInstance);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");

      if (req.url === WATCH_PATH) {
        res.setHeader(KEY_HEADER, publicKey);
        res.setHeader(
          PROOF_HEADER,
          NodeCrypto.sign(null, buildProof(nonce, currentInstance), key).toString("base64url"),
        );
        res.writeHead(200, { "Content-Type": "text/plain" });
        clients.add(res);
        res.on("close", () => clients.delete(res));
        res.write("\n");
        return;
      }

      const rawPath = (req.url ?? "/").split("?")[0];
      const rel = rawPath === "/" ? "index.html" : decodeURIComponent(rawPath.slice(1));
      const reply = (status, bytes, type) => {
        const signature = NodeCrypto.sign(
          null,
          buildProof(nonce, currentInstance, req.url, status, type, sha256(bytes)),
          key,
        ).toString("base64url");
        res.setHeader(PROOF_HEADER, signature);
        res.writeHead(status, { "Content-Type": type, "Content-Length": bytes.length });
        res.end(bytes);
      };

      if (
        !rawPath.startsWith("/") ||
        rel.includes("\\") ||
        rel.split("/").some((part) => !part || part === "." || part === "..")
      ) {
        return deny();
      }

      const filePath = NodePath.join(directory, rel);
      const resolvedRoot = NodeFS.realpathSync(directory);
      if (!NodeFS.existsSync(filePath)) return reply(404, Buffer.alloc(0), "text/plain");
      const resolvedFile = NodeFS.realpathSync(filePath);
      if (!resolvedFile.startsWith(resolvedRoot + NodePath.sep)) return deny();
      const bytes = await NodeFSPromises.readFile(resolvedFile);
      if (bytes.byteLength > 64 * 1024 * 1024) return deny(503);
      const mime = MIME_TYPES[NodePath.extname(rel).toLowerCase()] ?? "application/octet-stream";
      reply(200, bytes, mime);
    } catch {
      deny(503);
    }
  });

  const reloadTimer = setInterval(checkForReload, 1000);
  const heartbeatTimer = setInterval(() => {
    for (const stream of clients) stream.write("\n");
  }, HEARTBEAT_MS);
  reloadTimer.unref();
  heartbeatTimer.unref();

  server.on("close", () => {
    clearInterval(reloadTimer);
    clearInterval(heartbeatTimer);
    for (const stream of clients) stream.end();
    clients.clear();
  });

  return { server, publicKey, fingerprint: keyFingerprint(key) };
}
