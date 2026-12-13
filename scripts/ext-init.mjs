import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ExtensionError, parseManifest } from "../host/registry.mjs";

const html = (name) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width" />
    <title>${name}</title>
    <link rel="stylesheet" href="./style.css" />
    <script src="./app.js" defer></script>
  </head>
  <body>
    <main>
      <h1 id="project">${name}</h1>
      <label for="note">Note</label>
      <textarea id="note" rows="8" maxlength="4000"></textarea>
      <p id="status" role="status"></p>
    </main>
  </body>
</html>
`;

const css = `:root {
  color-scheme: light dark;
  font-family: system-ui, sans-serif;
}
html,
body {
  height: 100%;
  margin: 0;
}
body {
  background: var(--background, Canvas);
  color: var(--foreground, CanvasText);
}
main {
  display: grid;
  gap: 0.5rem;
  max-width: 40rem;
  padding: 1.5rem;
}
textarea {
  background: transparent;
  border: 1px solid var(--border, GrayText);
  border-radius: 0.375rem;
  color: inherit;
  font: inherit;
  padding: 0.5rem;
}
`;

const script = (
  native,
) => `// The host loads this page in a sandboxed frame and talks to it over one message port.
const nonce = new URLSearchParams(location.hash.slice(1)).get("nonce");
const { port1: port, port2 } = new MessageChannel();
const waiting = new Map();
let nextId = 0;

function call(method, params = {}) {
  const id = ++nextId;
  port.postMessage({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve, reject) => waiting.set(id, { resolve, reject }));
}

function applyTheme({ mode, variables }) {
  document.documentElement.style.colorScheme = mode;
  for (const [name, value] of Object.entries(variables))
    if (name.startsWith("--")) document.documentElement.style.setProperty(name, value);
}

const note = document.querySelector("#note");
const status = document.querySelector("#status");
let saved = null;
let saving = false;

async function start({ project, storage, theme }) {
  applyTheme(theme);
  document.querySelector("#project").textContent = project.name;
  note.value = storage.note ?? "";
  saved = note.value || null;
${
  native
    ? `  const { files } = await call("rpc", { method: "GET", route: "state" });
  status.textContent = files + " items in this project";
`
    : ""
}}

port.onmessage = ({ data }) => {
  if (data.type === "init") start(data).catch(show);
  else if (data.type === "theme") applyTheme(data.theme);
  else if (data.type === "dispose") port.close();
  else if (waiting.has(data.id)) {
    const { resolve, reject } = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error) reject(Error(data.error.message));
    else resolve(data.result);
  }
};
function show(error) {
  status.textContent = error.message;
}
async function save() {
  if (saving || (note.value || null) === saved) return;
  saving = true;
  try {
    while ((note.value || null) !== saved) {
      const value = note.value || null;
      status.textContent = "";
      try {
        await call("storage.set", { key: "note", value });
        saved = value;
      } catch (error) {
        if ((note.value || null) === value) {
          show(error);
          return;
        }
      }
    }
    status.textContent = "Saved";
  } finally {
    saving = false;
  }
}
note.addEventListener("input", save);
note.addEventListener("change", save);
parent.postMessage({ type: "ready", protocol: 2, nonce }, "*", [port2]);
`;

const server = (id) => `import { readdir } from "node:fs/promises";

// The host calls open() once for each project that uses this extension.
export function open({ project }) {
  return {
    async handle({ req, route, reply }) {
      if (req.method === "GET" && route === "state")
        return reply({ files: (await readdir(project.path)).length });
      return reply({ error: "Unknown operation" }, 404);
    },
    async executeCommand({ command }) {
      if (command !== ${JSON.stringify(id + ".count")}) throw Error("Unknown command");
      return { files: (await readdir(project.path)).length };
    },
  };
}
`;

export function initExtension(
  dir,
  { id = basename(dir).toLowerCase(), name, native = false } = {},
) {
  if (existsSync(dir) && readdirSync(dir).length)
    throw new ExtensionError("Choose a new or empty directory. No files were changed.");
  const title =
    name ??
    String(id)
      .split(".")
      .at(-1)
      .replace(/-+/g, " ")
      .replace(/^./, (letter) => letter.toUpperCase());
  const view = id + ".main";
  const manifest = {
    api: 2,
    id,
    name: title,
    version: "0.1.0",
    engines: { t3Host: "^2.0.0" },
    trust: native ? "native" : "web",
    web: { entry: "web/dist/index.html" },
    ...(native && { main: "server/index.mjs" }),
    activationEvents: ["onView:" + view],
    permissions: native ? ["storage", "project.read"] : ["storage"],
    contributes: {
      views: [{ id: view, title }],
      commands: [
        { id: id + ".open", title: "Open " + title, view },
        ...(native ? [{ id: id + ".count", title: "Count project files" }] : []),
      ],
    },
  };
  parseManifest(manifest);
  const escaped = title.replace(/[&<>"]/g, (letter) => `&#${letter.charCodeAt(0)};`);
  const files = {
    "plugin.json": JSON.stringify(manifest, null, 2) + "\n",
    "web/dist/index.html": html(escaped),
    "web/dist/style.css": css,
    "web/dist/app.js": script(native),
    ...(native && { "server/index.mjs": server(id) }),
  };
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, { flag: "wx" });
  }
  return manifest;
}
