// Shared by the host tests. Builds a temporary repository, store and library with small extensions.
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { start } from "./server.mjs";

export const clip = "01234567-89ab-4cde-8f01-23456789abcd";
export const video = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));

// A native extension whose routes expose what the host sent it.
const server = `
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
const read = (file) => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
export const pendingJobs = (project) => read(join(project.path, "jobs.json"));
export function open({ project, dataDir, deliver }) {
  if (existsSync(join(project.path, "broken"))) process.exit(3);
  appendFileSync(join(project.path, "opened"), "x");
  let working = false;
  const revoked = [];
  return {
    // A test ends the work from outside by creating this file.
    busy: () => working && !existsSync(join(project.path, "done")),
    disposeView: (view) => void revoked.push(view),
    receive: ({ path, name }) => ({ name, size: statSync(path).size }),
    executeCommand: ({ command, args }) => ({ command, args, project: project.id }),
    async agent({ name, arguments: args }) {
      if (name === "test_fail") throw Error("This tool failed.");
      if (name === "test_image") return { image: "aW1hZ2U=" };
      if (args.wait) await new Promise((done) => setTimeout(done, args.wait));
      appendFileSync(join(project.path, "calls"), name + (args.label ?? "") + " ");
      return { name, calls: readFileSync(join(project.path, "calls"), "utf8") };
    },
    async handle({ req, res, reply, route, id, file, read: body }) {
      if (route === "video") {
        const path = join(project.path, "video");
        const size = statSync(path).size;
        const range = /^bytes=(\\d+)-(\\d+)$/.exec(req.headers.range ?? "");
        const start = range ? +range[1] : 0, end = range ? +range[2] : size - 1;
        if (range) res.setHeader("Content-Range", "bytes " + start + "-" + end + "/" + size);
        res.setHeader("Set-Cookie", "private=1");
        res.writeHead(range ? 206 : 200, { "Content-Type": "video/mp4", "Accept-Ranges": "bytes", "Content-Length": end - start + 1 });
        const stream = createReadStream(path, { start, end });
        res.on("close", () => stream.destroy());
        return stream.pipe(res);
      }
      if (route === "import") {
        let size = 0;
        try {
          for await (const chunk of req) {
            if (!size) writeFileSync(join(project.path, "started"), req.headers.connection);
            size += chunk.length;
          }
        } catch {
          writeFileSync(join(project.path, "aborted"), String(size));
          throw Error("Upload aborted.");
        }
        return reply({ size, type: req.headers["content-type"], name: decodeURIComponent(id) });
      }
      if (route === "crash") process.exit(7);
      if (route === "pid") return reply({ pid: process.pid, env: process.env, dataDir, argv: process.argv });
      if (route === "work") { working = (await body()).on; return reply({}); }
      if (route === "revoked") return reply(revoked);
      if (route === "state") return reply({ view: id });
      if (route === "slow") { await new Promise((done) => setTimeout(done, 400)); return reply({}); }
      if (route === "send") return reply(await deliver(...(await body()).args));
      if (route === "echo") return reply(await body());
      res.writeHead(404).end();
    },
  };
}
`;
const tool = (name, readOnlyHint) => ({
  name,
  description: name,
  inputSchema: { type: "object" },
  annotations: { readOnlyHint },
});
const tools = [
  tool("test_read", true),
  tool("test_edit", false),
  tool("test_image", true),
  tool("test_fail", true),
];

export function manifest(id, { native = true, permissions, events = [], aliases = [] } = {}) {
  const base = ["storage", "ui.notify"];
  const all = ["project.read", "project.write", "resource.read", "resource.upload", "mcp", ...base];
  return {
    api: 2,
    id,
    aliases,
    name: id[0].toUpperCase() + id.slice(1),
    version: "1.0.0",
    engines: { t3Host: "^2.0.0" },
    trust: native ? "native" : "web",
    web: { entry: "web/dist/index.html" },
    ...(native && { main: "server/index.mjs" }),
    activationEvents: ["onView:" + id + ".main", ...events],
    permissions: permissions ?? (native ? all : base),
    contributes: {
      views: [{ id: id + ".main", title: id }],
      ...(native && {
        commands: [{ id: id + ".run", title: "Run" }],
        ...((permissions ?? all).includes("mcp") && {
          mcp: { id, title: id, tools: "server/tools.json" },
        }),
      }),
    },
  };
}

async function writeExtension(root, data) {
  const dir = join(root, "plugins", data.id);
  const files = {
    "plugin.json": JSON.stringify(data),
    "web/dist/index.html": "<!doctype html><script type=module src=assets/app.js></script>",
    "web/dist/assets/app.js": "export {};",
    "web/dist/notes.txt": "not servable",
    "server/index.mjs": server,
    "server/tools.json": JSON.stringify(tools),
  };
  for (const [name, text] of Object.entries(files)) {
    if (name.startsWith("server/") && !data.main) continue;
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), text);
  }
}

export async function temporary(t) {
  const previous = process.env.TMPDIR;
  // Worker socket paths have a 104-byte limit on macOS.
  const dir = await realpath(await mkdtemp(join(tmpdir(), "t3b-")));
  process.env.TMPDIR = join(dir, "t");
  await mkdir(process.env.TMPDIR);
  t.after(async () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

export async function companion(t, manifests, { prepare, updater } = {}) {
  const dir = await temporary(t);
  const root = join(dir, "repo");
  const storeDir = join(dir, "store");
  const library = join(dir, "library");
  const connection = join(dir, "connection.json");
  for (const data of manifests) await writeExtension(root, data);
  await mkdir(library);
  await writeFile(join(library, "video"), video);
  await prepare?.({ dir, root, library });
  const ids = manifests.map((data) => data.id);
  let server;

  async function open() {
    server = start(library, connection, undefined, ids, updater, { storeDir, root });
    await once(server, "listening");
    for (let i = 0; i < 400 && !existsSync(connection); i++) await delay(25);
    const { url } = JSON.parse(await readFile(connection, "utf8"));
    const call = async (method, path, body, headers) => {
      const response = await fetch(url + path, {
        method,
        headers,
        body: body && JSON.stringify(body),
      });
      const text = await response.text();
      return { status: response.status, data: text ? JSON.parse(text) : null };
    };
    const ok = async (...args) => {
      const { status, data } = await call(...args);
      if (status >= 300) throw Error(`${args[0]} ${args[1]}: ${status} ${JSON.stringify(data)}`);
      return data;
    };
    const summary = async (id) =>
      (await ok("GET", "extensions")).extensions.find((item) => item.id === id);
    async function session(id, projectId = "default") {
      const value = await ok("POST", "sessions", {
        extensionId: id,
        viewId: id + ".main",
        projectId,
      });
      const rpc = (method, params) => call("POST", `sessions/${value.sid}/rpc`, { method, params });
      return {
        ...value,
        rpc,
        get: async (route) => (await rpc("rpc", { method: "GET", route })).data,
        post: async (route, data) => (await rpc("rpc", { method: "POST", route, data })).data,
      };
    }
    return { url, call, ok, summary, session };
  }
  async function close() {
    if (!server) return;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    server = undefined;
  }
  t.after(close);
  return { dir, root, storeDir, library, connection, open, close };
}
