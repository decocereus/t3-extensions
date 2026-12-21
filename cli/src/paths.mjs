import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export const DEFAULT_REGISTRY_URL = "https://t3extensions.com/registry.json";

export function resolveHome(env = process.env) {
  return NodePath.resolve(env.T3EXT_HOME || NodePath.join(NodeOS.homedir(), ".t3-extensions"));
}

export function resolvePaths(env = process.env) {
  const home = resolveHome(env);
  return {
    home,
    activeDir: NodePath.join(home, "active"),
    previousDir: NodePath.join(home, "previous"),
    cacheDir: NodePath.join(home, "cache"),
    extensionsDir: NodePath.join(home, "extensions"),
    keysDir: NodePath.join(home, "keys"),
    stateFile: NodePath.join(home, "state.json"),
    serverFile: NodePath.join(home, "server.json"),
    logFile: NodePath.join(home, "server.log"),
    registryUrl: env.T3EXT_REGISTRY_URL || DEFAULT_REGISTRY_URL,
  };
}

export function readState(stateFile) {
  try {
    return JSON.parse(NodeFS.readFileSync(stateFile, "utf8"));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return { active: null, extensions: {} };
    }
    throw new Error(`Could not read state file ${stateFile}.`, { cause: error });
  }
}

export function writeState(stateFile, state) {
  NodeFS.mkdirSync(NodePath.dirname(stateFile), { recursive: true, mode: 0o700 });
  const temp = `${stateFile}.${process.pid}.${Date.now()}.tmp`;
  NodeFS.writeFileSync(temp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  NodeFS.renameSync(temp, stateFile);
}
