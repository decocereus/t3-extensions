import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";

export function libraryAt(root) {
  NodeFS.mkdirSync(root, { recursive: true });
  const library = NodePath.join(root, "Projects");
  const identity = NodeCrypto.createHash("sha256")
    .update(NodePath.resolve(root))
    .digest("hex")
    .slice(0, 16);
  const projectCache = new Map();
  function readProjectName(path) {
    const file = NodePath.join(path, "project.json");
    const info = NodeFS.statSync(file, { bigint: true, throwIfNoEntry: false });
    if (!info) {
      projectCache.delete(path);
      return null;
    }
    const stamp = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
    const cached = projectCache.get(path);
    if (cached && cached.stamp === stamp) return cached.name;
    try {
      const { name } = JSON.parse(NodeFS.readFileSync(file, "utf8"));
      const valid = typeof name === "string" && name.trim() ? name : null;
      projectCache.set(path, { stamp, name: valid });
      return valid;
    } catch {
      projectCache.set(path, { stamp, name: null });
      return null;
    }
  }
  function entries() {
    const list = [{ id: "default", name: NodePath.basename(root), path: root }];
    let dirStat;
    try {
      dirStat = NodeFS.lstatSync(library);
    } catch (error) {
      if (error.code === "ENOENT") {
        projectCache.clear();
        return list;
      }
      throw error;
    }
    if (!dirStat.isDirectory()) throw Error("Choose a library with a regular Projects directory.");
    const seen = new Set();
    for (const d of NodeFS.readdirSync(library, { withFileTypes: true })) {
      if (!d.isDirectory() || !/^[a-f0-9-]{36}$/.test(d.name)) continue;
      const path = NodePath.join(library, d.name);
      seen.add(path);
      const name = readProjectName(path);
      if (name) list.push({ id: d.name, name, path });
    }
    if (projectCache.size > seen.size) {
      for (const path of projectCache.keys()) if (!seen.has(path)) projectCache.delete(path);
    }
    return list.sort((a, b) =>
      a.id === b.id
        ? 0
        : a.id === "default"
          ? -1
          : b.id === "default"
            ? 1
            : a.name.localeCompare(b.name),
    );
  }
  function createProject(input) {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 80 || /[\\/\x00-\x1f]/.test(name) || [".", ".."].includes(name))
      throw Error("Choose a project name without slashes, up to 80 characters.");
    if (entries().some((item) => item.name.toLowerCase() === name.toLowerCase()))
      throw Error("A project with that name already exists.");
    const id = NodeCrypto.randomUUID();
    const path = NodePath.join(library, id);
    NodeFS.mkdirSync(library, { recursive: true });
    NodeFS.mkdirSync(path);
    NodeFS.writeFileSync(
      NodePath.join(path, "project.json"),
      JSON.stringify({ schemaVersion: 1, name, id }, null, 2) + "\n",
      { flag: "wx" },
    );

    return { id, name, path };
  }

  return { id: identity, entries, createProject };
}
