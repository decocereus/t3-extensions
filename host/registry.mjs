import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";

export const HOST_VERSION = "2.0.0";
export const MAX_MANIFEST = 64 * 1024;
export const root = fileURLToPath(new URL("../", import.meta.url));
export const config = join(root, "plugins.json");

// `status` and `code` are the HTTP status and stable code the companion returns.
export class ExtensionError extends Error {
  constructor(message, code = "INVALID", status = 400) {
    super(message);
    this.name = "ExtensionError";
    this.code = code;
    this.status = status;
  }
}

const SLUG = "[a-z][a-z0-9-]{0,47}";
const ID = new RegExp(`^${SLUG}(?:\\.${SLUG})?$`);
const OWNED = new RegExp(`^${SLUG}(?:\\.${SLUG})?\\.${SLUG}$`);
const NUMBER = "(?:0|[1-9]\\d{0,8})";
const PRE = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
const VERSION = new RegExp(
  `^${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-${PRE}(?:\\.${PRE})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
);
const RANGE = new RegExp(`^\\^?2\\.${NUMBER}\\.${NUMBER}$`);
const PERMISSIONS = new Set([
  "project.read",
  "project.write",
  "resource.read",
  "resource.upload",
  "network",
  "process.spawn",
  "handoff.receive",
  "ui.openView",
  "ui.notify",
  "composer.brief",
  "storage",
  "clipboard.write",
  "mcp",
]);
const NATIVE_ONLY = new Set(["project.read", "project.write", "network", "process.spawn", "mcp"]);

export const isId = (value) => typeof value === "string" && ID.test(value);
export const isVersion = (value) =>
  typeof value === "string" && value.length <= 100 && VERSION.test(value);
export function isLabel(value) {
  return (
    typeof value === "string" &&
    value === value.trim() &&
    value.length >= 1 &&
    value.length <= 64 &&
    !/[\x00-\x1f\x7f-\x9f]/.test(value)
  );
}

// Checks a package member or manifest path, which always uses forward slashes.
export function isSafePath(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !/[\x00-\x1f\x7f\\]/.test(value) &&
    !/%(?:2e|2f|5c|00)/i.test(value) &&
    !/^[A-Za-z]:/.test(value) &&
    value.split("/").every((part) => part && part !== "." && part !== "..")
  );
}

// Returns an absolute path only when every component is real and stays inside `dir`.
export function regularFile(dir, path) {
  if (!isSafePath(path)) throw new ExtensionError("Invalid package path.", "INVALID_PATH");
  const base = realpathSync(dir);
  const parts = path.split("/");
  let current = base;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) throw new ExtensionError("Missing file: " + path, "MISSING_FILE");
    if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())
      throw new ExtensionError("Expected a regular file: " + path, "INVALID_PATH");
  }
  if (realpathSync(current) !== current)
    throw new ExtensionError("Expected a regular file: " + path, "INVALID_PATH");
  return current;
}

export function supportsHost(range, version = HOST_VERSION) {
  if (typeof range !== "string" || !RANGE.test(range)) return false;
  const want = range.replace("^", "").split(".").map(Number);
  const have = version.split(".").map(Number);
  if (!range.startsWith("^")) return want.every((part, index) => part === have[index]);
  return want[0] === have[0] && (have[1] > want[1] || (have[1] === want[1] && have[2] >= want[2]));
}
// Semantic Versioning precedence. Build metadata does not affect it.
export function compareVersions(a, b) {
  const [x, y] = [a, b].map((version) => {
    if (!isVersion(version)) throw new ExtensionError("Invalid extension version.");
    const [, core, pre] = /^([\d.]+)(?:-([^+]+))?/.exec(version);
    return { core: core.split("."), pre: pre?.split(".") ?? [] };
  });
  const order = (p, q) => {
    const [n, m] = [p, q].map((part) => /^\d+$/.test(part));
    if (n && m) return Number(p) - Number(q);
    if (n !== m) return n ? -1 : 1;
    return p < q ? -1 : p > q ? 1 : 0;
  };
  for (let i = 0; i < 3; i++) if (order(x.core[i], y.core[i])) return order(x.core[i], y.core[i]);
  if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++)
    if (order(x.pre[i], y.pre[i])) return order(x.pre[i], y.pre[i]);
  return x.pre.length - y.pre.length;
}

export const isRange = (value) => typeof value === "string" && RANGE.test(value);

function fail(message) {
  throw new ExtensionError(message, "INVALID_MANIFEST");
}
function object(value, name, required, optional = []) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail(name + " must be an object.");
  for (const key of required) if (!Object.hasOwn(value, key)) fail(`${name} needs "${key}".`);
  for (const key of Object.keys(value))
    if (!required.includes(key) && !optional.includes(key))
      fail(`${name} has unknown field "${key}".`);
  return value;
}
function list(value, name) {
  if (!Array.isArray(value) || value.length > 256) fail(name + " must be an array.");
  return value;
}
function strings(value, name, valid) {
  list(value, name);
  for (const item of value)
    if (typeof item !== "string" || !valid(item)) fail(`${name} has an invalid entry.`);
  if (new Set(value).size !== value.length) fail(name + " has duplicates.");
  return [...value];
}

export function parseManifest(data) {
  object(
    data,
    "The manifest",
    [
      "api",
      "id",
      "name",
      "version",
      "engines",
      "trust",
      "activationEvents",
      "permissions",
      "contributes",
    ],
    ["$schema", "aliases", "web", "main"],
  );
  if (data.api !== 2) fail("This host supports extension API 2.");
  if (data.$schema !== undefined && typeof data.$schema !== "string") fail("$schema must be text.");
  const { id, trust } = data;
  if (!isId(id)) fail("Invalid extension ID.");
  const owned = (value) =>
    typeof value === "string" && OWNED.test(value) && value.slice(0, value.lastIndexOf(".")) === id;
  const aliases = strings(data.aliases ?? [], "aliases", isId);
  if (aliases.includes(id)) fail("An alias repeats the extension ID.");
  if (!isLabel(data.name)) fail("Choose an extension name of up to 64 characters.");
  if (!isVersion(data.version)) fail("The version must be a semantic version.");
  object(data.engines, "engines", ["t3Host"]);
  if (!isRange(data.engines.t3Host)) fail("engines.t3Host must be 2.x.y or ^2.x.y.");
  if (!["web", "native"].includes(trust)) fail("trust must be web or native.");
  if (data.web === undefined && data.main === undefined) fail("The manifest needs web or main.");

  let web;
  if (data.web !== undefined) {
    const { entry } = object(data.web, "web", ["entry"]);
    if (!isSafePath(entry) || !/^web\/dist\/.+\.html$/.test(entry))
      fail("web.entry must be an HTML file inside web/dist/.");
    web = { entry };
  }
  if (data.main !== undefined && (!isSafePath(data.main) || !/^server\/.+\.mjs$/.test(data.main)))
    fail("main must be an .mjs file inside server/.");
  if (trust === "native" && data.main === undefined) fail("A native extension needs main.");
  if (trust === "web" && data.main !== undefined) fail("A web extension cannot use main.");

  const permissions = strings(
    data.permissions,
    "permissions",
    (value) =>
      PERMISSIONS.has(value) ||
      (value.startsWith("handoff.send:") && isId(value.slice(13))) ||
      (value.startsWith("commands.execute:") && OWNED.test(value.slice(17))),
  );
  if (trust === "web" && permissions.some((value) => NATIVE_ONLY.has(value)))
    fail("A web extension cannot request native permissions.");

  object(data.contributes, "contributes", [], ["views", "commands", "mcp"]);
  const views = list(data.contributes.views ?? [], "views").map((view) => {
    object(view, "A view", ["id", "title"], ["order"]);
    const { order = 100 } = view;
    if (!owned(view.id) || !isLabel(view.title) || !Number.isSafeInteger(order))
      fail("Invalid view in " + id + ".");
    return { id: view.id, title: view.title, order };
  });
  if (views.length && !web) fail("Views need a web entry.");
  const commands = list(data.contributes.commands ?? [], "commands").map((command) => {
    object(command, "A command", ["id", "title"], ["view"]);
    if (!owned(command.id) || !isLabel(command.title)) fail("Invalid command in " + id + ".");
    if (command.view === undefined) {
      if (data.main === undefined) fail("A command without a view needs main.");
      return { id: command.id, title: command.title };
    }
    if (!views.some((view) => view.id === command.view))
      fail("A command must open a view from the same extension.");
    return { id: command.id, title: command.title, view: command.view };
  });
  for (const items of [views, commands])
    if (new Set(items.map((item) => item.id)).size !== items.length)
      fail("Duplicate contribution in " + id + ".");
  const contributes = { views, commands };
  if (data.contributes.mcp !== undefined) {
    const mcp = object(data.contributes.mcp, "mcp", ["id", "title", "tools"]);
    if ((mcp.id !== id && !owned(mcp.id)) || !isLabel(mcp.title)) fail("Invalid MCP contribution.");
    if (!isSafePath(mcp.tools) || !/^server\/.+\.json$/.test(mcp.tools))
      fail("mcp.tools must be a JSON file inside server/.");
    if (trust !== "native" || !permissions.includes("mcp"))
      fail("MCP tools need native trust and the mcp permission.");
    contributes.mcp = { id: mcp.id, title: mcp.title, tools: mcp.tools };
  }

  const activationEvents = strings(data.activationEvents, "activationEvents", (value) => {
    if (["onStartupFinished", "onHandoff", "onMcp"].includes(value)) return true;
    const [kind, ...rest] = value.split(":");
    const target = rest.join(":");
    if (kind === "onView") return views.some((view) => view.id === target);
    return kind === "onCommand" && commands.some((command) => command.id === target);
  });
  return {
    api: 2,
    id,
    aliases,
    name: data.name,
    version: data.version,
    engines: { t3Host: data.engines.t3Host },
    trust,
    ...(web && { web }),
    ...(data.main !== undefined && { main: data.main }),
    activationEvents,
    permissions,
    contributes,
  };
}

// An API 1 extension keeps its server. Its view appears once a built HTML entry exists.
function upgrade(data, dir) {
  if (
    !isId(data.id) ||
    !isLabel(data.name) ||
    !isVersion(data.version) ||
    (data.legacyRoutes !== undefined && typeof data.legacyRoutes !== "boolean")
  )
    fail("Invalid API 1 manifest.");
  let web;
  try {
    regularFile(dir, "web/dist/index.html");
    web = { entry: "web/dist/index.html" };
  } catch (error) {
    if (!(error instanceof ExtensionError)) throw error;
  }
  const view = data.id + ".main";
  return {
    ...parseManifest({
      api: 2,
      id: data.id,
      name: data.name,
      version: data.version,
      engines: { t3Host: "^2.0.0" },
      trust: "native",
      ...(web && { web }),
      main: "server/index.mjs",
      activationEvents: web ? ["onView:" + view] : [],
      permissions: [
        "project.read",
        "project.write",
        "resource.read",
        "resource.upload",
        "network",
        "process.spawn",
        "ui.openView",
        "ui.notify",
      ],
      contributes: { views: web ? [{ id: view, title: data.name }] : [] },
    }),
    api: 1,
  };
}

export function readManifest(dir, { legacy = false } = {}) {
  const file = regularFile(dir, "plugin.json");
  if (lstatSync(file).size > MAX_MANIFEST) fail("plugin.json is larger than 64 KiB.");
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    fail("plugin.json is not valid JSON.");
  }
  if (legacy && data?.api === 1) {
    const manifest = upgrade(data, dir);
    return { ...manifest, legacyRoutes: data.legacyRoutes === true || manifest.id === "studio" };
  }
  const manifest = parseManifest(data);
  return { ...manifest, legacyRoutes: manifest.id === "studio" };
}

export function readTools(dir, manifest) {
  if (!manifest.contributes.mcp) return [];
  const file = regularFile(dir, manifest.contributes.mcp.tools);
  if (lstatSync(file).size > 1024 * 1024) fail("The MCP tool list is larger than 1 MiB.");
  let tools;
  try {
    tools = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    fail("The MCP tool list is not valid JSON.");
  }
  list(tools, "The MCP tool list");
  const names = new Set();
  for (const tool of tools) {
    if (
      !tool ||
      typeof tool.name !== "string" ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(tool.name) ||
      typeof tool.description !== "string" ||
      tool.inputSchema?.type !== "object" ||
      names.has(tool.name)
    )
      fail("Invalid or duplicate MCP tool.");
    names.add(tool.name);
  }
  return tools;
}

export function validateFiles(dir, manifest) {
  if (manifest.web) regularFile(dir, manifest.web.entry);
  if (manifest.main) regularFile(dir, manifest.main);
  readTools(dir, manifest);
}

export function checkRegistry(manifests) {
  const seen = { id: new Map(), view: new Map(), command: new Map(), mcp: new Map() };
  const claim = (kind, value, owner) => {
    const other = seen[kind].get(value);
    if (other)
      throw new ExtensionError(
        `${owner} and ${other} both declare the ${kind} "${value}".`,
        "EXTENSION_CONFLICT",
        409,
      );
    seen[kind].set(value, owner);
  };
  for (const { id, aliases, contributes } of manifests) {
    for (const value of [id, ...aliases]) claim("id", value, id);
    for (const view of contributes.views) claim("view", view.id, id);
    for (const command of contributes.commands) claim("command", command.id, id);
    if (contributes.mcp) claim("mcp", contributes.mcp.id, id);
  }
}

// Reads a plugin from a source checkout. The generated web bundle is optional here.
export function pluginInfo(id, dir = join(root, "plugins", String(id))) {
  if (!isId(id)) throw new ExtensionError("Invalid plugin ID.");
  const manifest = readManifest(dir, { legacy: true });
  if (manifest.id !== id) fail("The manifest ID does not match " + id + ".");
  if (manifest.main) regularFile(dir, manifest.main);
  return manifest;
}
export function registry(ids = JSON.parse(readFileSync(config, "utf8"))) {
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length)
    throw new ExtensionError("List each plugin once.");
  const plugins = ids.map((id) => pluginInfo(id));
  checkRegistry(plugins);
  if (plugins.filter((plugin) => plugin.legacyRoutes).length > 1)
    throw new ExtensionError("Only one legacy route owner is allowed.");
  return plugins;
}
// In-process loading for tests. Production runs native code in a supervised worker.
export async function loadPlugins(ids) {
  const result = new Map();
  for (const plugin of registry(ids)) {
    if (!plugin.main) continue;
    const mod = await import(pathToFileURL(join(root, "plugins", plugin.id, plugin.main)));
    if (typeof mod.open !== "function") throw Error("Missing open() in " + plugin.id);
    result.set(plugin.id, {
      ...plugin,
      open: mod.open,
      shouldResume: mod.shouldResume,
      pendingJobs: mod.pendingJobs,
    });
  }
  return result;
}
