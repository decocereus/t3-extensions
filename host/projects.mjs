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
  function entries() {
    const list = [{ id: "default", name: NodePath.basename(root), path: root }];
    if (!NodeFS.existsSync(library)) return list;
    if (!NodeFS.lstatSync(library).isDirectory())
      throw Error("Choose a library with a regular Projects directory.");
    for (const d of NodeFS.readdirSync(library, { withFileTypes: true })) {
      if (!d.isDirectory() || !/^[a-f0-9-]{36}$/.test(d.name)) continue;
      const path = NodePath.join(library, d.name);
      try {
        const { name } = JSON.parse(
          NodeFS.readFileSync(NodePath.join(path, "project.json"), "utf8"),
        );
        if (typeof name === "string" && name.trim()) list.push({ id: d.name, name, path });
      } catch {
        continue;
      }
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
