import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export function frontendId(path) {
  return NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");
}

// A custom frontend reloads as soon as index.html changes. Switch it last, at companion startup.
export function activatePending(directory) {
  const pending = NodePath.join(directory, ".studio-next");
  const marker = NodePath.join(pending, "replace.sha256");
  if (!NodeFS.existsSync(marker)) return;
  const index = NodePath.join(directory, "index.html");
  if (frontendId(index) !== NodeFS.readFileSync(marker, "utf8").trim()) {
    console.warn("The frontend was rebuilt after staging. Keeping your current build.");
    return;
  }
  const files = NodePath.join(pending, "build");
  for (const name of NodeFS.readdirSync(files)) {
    if (name === "index.html" || name === "studio-connect.json") continue;
    NodeFS.cpSync(NodePath.join(files, name), NodePath.join(directory, name), { recursive: true });
  }
  NodeFS.renameSync(NodePath.join(files, "index.html"), index);
  NodeFS.rmSync(pending, { recursive: true, force: true });
  console.log("Activated the staged Studio frontend.");
}
