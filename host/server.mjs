import { updates } from "./updates.mjs";
import { loadPlugins } from "./registry.mjs";
import { libraryAt } from "./projects.mjs";
import { activatePending } from "./frontend.mjs";
import * as NodeHttp from "node:http";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";
const plugins = await loadPlugins();

export async function readBody(req) {
  let body = "";
  req.setEncoding("utf8");
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 250000) throw Error("Request too large.");
  }

  return JSON.parse(body || "{}");
}

export function start(root, connection, generationCli, enabled = plugins, updater = null) {
  process.umask(0o077);
  const library = libraryAt(root);
  const legacy = [...enabled.values()].find((p) => p.legacyRoutes)?.id;
  const active = new Map();
  function peers(pluginId) {
    return [...active.values()].flatMap((instances) =>
      instances.has(pluginId) ? [instances.get(pluginId)] : [],
    );
  }
  function busy() {
    return [...active.values()].some((instances) =>
      [...instances.values()].some((p) => p.busy?.()),
    );
  }
  function instance(projectId, pluginId) {
    const plugin = enabled.get(pluginId);
    if (!plugin) throw Error("Plugin unavailable");
    const instances = active.get(projectId) ?? new Map();
    if (!instances.has(pluginId)) {
      const project = library.entries().find((p) => p.id === projectId);
      if (!project) throw Error("Choose an existing project.");
      // A handoff never takes a destination path or project ID from the client.
      const deliver = (to, resource) => {
        const receiver = instance(projectId, to);
        if (!receiver.receive) throw Error("Destination cannot receive files");
        return receiver.receive(resource);
      };
      const value = plugin.open({
        project,
        generationCli,
        peers: () => peers(pluginId),
        busy,
        deliver,
      });
      instances.set(pluginId, value);
      active.set(projectId, instances);
    }
    return instances.get(pluginId);
  }
  const secret = NodeCrypto.randomBytes(32).toString("hex");
  const server = NodeHttp.createServer(async (req, res) => {
    const origin = req.headers.origin;
    if (
      req.headers.host !== "127.0.0.1:" + server.address().port ||
      (origin && !["t3code://app", "t3code-dev://app"].includes(origin))
    )
      return res.writeHead(403).end();
    // The packaged desktop client strips the Origin header on loopback requests.
    res.setHeader("Access-Control-Allow-Origin", origin ?? "t3code://app");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "content-type,range");
    if (req.method === "OPTIONS") return res.writeHead(204).end();
    const [, token, ...parts] = req.url.split("/");
    const projectId = parts[0] === "project" ? parts.splice(0, 2)[1] : "default";
    const pluginId = parts[0] === "plugins" ? parts.splice(0, 2)[1] : null;
    const [route, id, file] = parts;
    if (token !== secret) return res.writeHead(403).end();
    const reply = (data, status = 200) =>
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
    try {
      if (!pluginId && route === "projects") {
        if (req.method === "GET")
          return reply({
            libraryId: library.id,
            projects: library.entries(),
            plugins: [...enabled.keys()],
          });
        if (req.method === "POST") return reply(library.createProject(await readBody(req)), 201);
        return res.writeHead(405).end();
      }
      if (!pluginId && route === "health") return reply({ path: root, processing: busy() });
      if (
        !pluginId &&
        route === "upstream" &&
        updater &&
        parts.length <= 2 &&
        projectId === "default"
      ) {
        if (req.method === "GET" && !id)
          return reply({ ...updater.snapshot(), processing: busy() });
        if (req.method !== "POST" || !id) return res.writeHead(405).end();
        const { version, current, build } = await readBody(req);
        if ((id === "apply" || id === "stage") && busy())
          throw Error("Wait for media jobs to finish.");
        return reply(updater.begin(id, version, current, build), 202);
      }
      if (req.method === "POST" && updater?.applying())
        return reply({ error: "Update in progress. Try again after reload." }, 409);
      const selected = pluginId ?? legacy;
      if (!enabled.has(selected)) return res.writeHead(404).end();
      const app = instance(projectId, selected);
      await app.handle({ req, res, reply, route, id, file, read: () => readBody(req) });
    } catch (error) {
      if (!res.headersSent) reply({ error: error.message }, 400);
    }
  });
  server.once("close", () => {
    for (const instances of active.values())
      for (const plugin of instances.values()) plugin.stop?.();
  });
  server.listen(0, "127.0.0.1", () => {
    for (const entry of library.entries())
      for (const plugin of enabled.values()) {
        if (plugin.shouldResume?.(entry)) instance(entry.id, plugin.id);
      }
    NodeFS.writeFileSync(
      connection,
      JSON.stringify({ url: `http://127.0.0.1:${server.address().port}/${secret}/` }),
      { mode: 0o600 },
    );
    console.log(
      "T3 Extensions is ready.\nProject: " +
        root +
        "\nCustom frontend: " +
        NodePath.resolve(connection, ".."),
    );
  });
  return server;
}
if (
  process.argv[1] &&
  NodeFS.existsSync(process.argv[1]) &&
  NodeFS.realpathSync(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
) {
  const connection = NodeURL.fileURLToPath(
    new URL("../Frontend/studio-connect.json", import.meta.url),
  );
  if (!NodeFS.existsSync(NodePath.join(NodePath.dirname(connection), "index.html")))
    throw Error("Build the frontend first with npm run build.");
  if (NodeFS.existsSync(connection)) {
    const current = JSON.parse(NodeFS.readFileSync(connection, "utf8")).url;
    if (/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{64}\/$/.test(current)) {
      const live = await fetch(current + "health", {
        signal: AbortSignal.timeout(4000),
        redirect: "error",
      }).catch((e) => {
        if (e.cause?.code === "ECONNREFUSED") return null;
        throw e;
      });
      if (live)
        throw Error(
          "A companion is already running. Switch projects with the folder menu, or stop the companion to change libraries.",
        );
    }
  }
  activatePending(NodePath.dirname(connection));
  const server = start(
    NodePath.resolve(process.argv[2] || NodePath.join(NodeOS.homedir(), "T3 Projects")),
    connection,
    undefined,
    plugins,
    updates(),
  );
  for (const event of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(event, () => {
      if (
        NodeFS.existsSync(connection) &&
        JSON.parse(NodeFS.readFileSync(connection, "utf8")).url.startsWith(
          "http://127.0.0.1:" + server.address().port + "/",
        )
      )
        NodeFS.rmSync(connection);
      server.close();
      server.closeAllConnections();
    });
}
