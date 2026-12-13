// Temporary extensions, stores and runtimes for tests.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), "t3-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
export function writeFiles(dir, files) {
  for (const [path, data] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), typeof data === "string" ? data : JSON.stringify(data));
  }
  return dir;
}
export function manifest(id, changes = {}) {
  const trust = changes.trust ?? "native";
  const view = { id: id + ".main", title: id };
  return {
    api: 2,
    id,
    name: id,
    version: "1.0.0",
    engines: { t3Host: "^2.0.0" },
    trust,
    web: { entry: "web/dist/index.html" },
    ...(trust === "native" && { main: "server/index.mjs" }),
    activationEvents: [],
    permissions: trust === "native" ? ["project.read", "mcp"] : ["storage"],
    contributes: {
      views: [view],
      commands: [
        { id: id + ".open", title: "Open", view: view.id },
        ...(trust === "native" ? [{ id: id + ".count", title: "Count" }] : []),
      ],
      ...(trust === "native" && { mcp: { id, title: id, tools: "server/tools.json" } }),
    },
    ...changes,
  };
}
export function extension(dir, id, changes = {}, files = {}) {
  const data = manifest(id, changes);
  return writeFiles(dir, {
    "plugin.json": data,
    "web/dist/index.html": "<!doctype html><title>" + id + "</title>",
    ...(data.trust === "native" && {
      "server/index.mjs": "export const open = () => ({});",
      "server/tools.json": [
        { name: "count", description: "Count", inputSchema: { type: "object" } },
      ],
    }),
    ...files,
  });
}
