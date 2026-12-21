import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export const DEFAULT_REGISTRY_URL = "https://t3extensions.com/registry.json";
export const DEFAULT_REGISTRIES_URL = "https://t3extensions.com/r/registries.json";

export function resolveHome(env = process.env) {
  return NodePath.resolve(env.T3EXT_HOME || NodePath.join(NodeOS.homedir(), ".t3-extensions"));
}

export function resolvePaths(env = process.env) {
  const home = resolveHome(env);
  return {
    home,
    activeDir: NodePath.join(home, "active"),
    previousDir: NodePath.join(home, "previous"),
    stateFile: NodePath.join(home, "state.json"),
    configFile: NodePath.join(home, "config.json"),
    registryUrl: env.T3EXT_REGISTRY_URL || DEFAULT_REGISTRY_URL,
    registriesUrl: env.T3EXT_REGISTRIES_URL || DEFAULT_REGISTRIES_URL,
  };
}

function readJsonOrDefault(filePath, fallback) {
  try {
    return JSON.parse(NodeFS.readFileSync(filePath, "utf8"));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return fallback;
    }
    throw new Error(`Could not read JSON file ${filePath}.`, { cause: error });
  }
}

function writeJsonAtomic(filePath, data) {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  NodeFS.writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  NodeFS.renameSync(temp, filePath);
}

export function readState(stateFile) {
  return readJsonOrDefault(stateFile, { active: null, previous: null });
}

export function writeState(stateFile, state) {
  writeJsonAtomic(stateFile, state);
}

export function readConfig(configFile) {
  const cfg = readJsonOrDefault(configFile, { registries: {} });
  if (!cfg.registries || typeof cfg.registries !== "object") cfg.registries = {};
  return cfg;
}

export function writeConfig(configFile, config) {
  writeJsonAtomic(configFile, config);
}
