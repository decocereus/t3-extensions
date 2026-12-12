import { readFileSync, statSync, realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve, join } from "node:path";

export const root = fileURLToPath(new URL("../", import.meta.url));
export const config = join(root, "plugins.json");
export function pluginInfo(id, dir = join(root, "plugins", String(id))) {
  if (typeof id !== "string" || !/^[a-z][a-z0-9-]{0,47}$/.test(id))
    throw Error("Invalid plugin ID");
  const manifest = JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8"));
  if (
    manifest.id !== id ||
    manifest.api !== 1 ||
    typeof manifest.name !== "string" ||
    !manifest.name.trim() ||
    manifest.name.length > 40 ||
    !/^\d+\.\d+\.\d+$/.test(manifest.version)
  )
    throw Error("Invalid plugin manifest for " + id);
  for (const path of ["web/index.tsx", "server/index.mjs"]) {
    const p = resolve(dir, path);
    if (!statSync(p).isFile() || realpathSync(p) !== p)
      throw Error("Expected a regular file at " + p);
  }
  return {
    id,
    name: manifest.name,
    version: manifest.version,
    legacyRoutes: manifest.legacyRoutes === true,
  };
}
export function registry(ids = JSON.parse(readFileSync(config, "utf8"))) {
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length)
    throw Error("Enable at least one plugin, without duplicates.");
  const plugins = ids.map((id) => pluginInfo(id));
  if (plugins.filter((p) => p.legacyRoutes).length > 1)
    throw Error("Only one legacy route owner is allowed.");
  return plugins;
}
export async function loadPlugins(ids) {
  const result = new Map();
  for (const plugin of registry(ids)) {
    const mod = await import(pathToFileURL(join(root, "plugins", plugin.id, "server/index.mjs")));
    if (typeof mod.open !== "function") throw Error("Missing open() in " + plugin.id);
    result.set(plugin.id, { ...plugin, open: mod.open, shouldResume: mod.shouldResume });
  }
  return result;
}
