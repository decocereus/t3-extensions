import {
  createEnvironmentRpcCommand,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthFilesystemReadScope,
  AuthTerminalOperateScope,
  EnvironmentId,
  WS_METHODS,
} from "@t3tools/contracts";
import { mSource, msg } from "gt-react";
import { connectionAtomRuntime } from "~/connection/runtime";
import { isElectron } from "~/env";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { readEnvironment } from "~/state/environments";
import { canForwardPorts } from "~/state/portForwards";
import { readEnvironmentScope, readEnvironmentScopeDenied } from "~/state/session";
import { call } from "./api";
import {
  createRelayPool,
  type Machine,
  type RelayProblem,
  type ToolRelay,
} from "./toolRelayPool";

export { threadHash, type ToolRelay } from "./toolRelayPool";

// T3's own file reads keep their contents for minutes. This one must not keep the credential.
const readBridgeFile = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "tools:read-companion-address",
  tag: WS_METHODS.projectsReadFile,
});

const SCOPES = [AuthFilesystemReadScope, AuthTerminalOperateScope] as const;

function findMachine(id: string): Machine | null {
  const environmentId = EnvironmentId.make(id);
  const environment = readEnvironment(environmentId);
  if (!environment) return null;
  const { label, entry, connection, serverConfig } = environment;
  const own = isElectron && entry.target._tag === "PrimaryConnectionTarget";
  function problem(): RelayProblem | undefined {
    if (!isElectron) return "UNSUPPORTED";
    if (connection.phase !== "connected" || !serverConfig) return "OFFLINE";
    if (own) return undefined;
    if (!canForwardPorts(environment!)) return "UNSUPPORTED";
    if (SCOPES.some((scope) => readEnvironmentScopeDenied(environmentId, scope)))
      return "FORBIDDEN";
    // The machine has not said yet what this sign-in may do.
    if (!SCOPES.every((scope) => readEnvironmentScope(environmentId, scope))) return "OFFLINE";
    return undefined;
  }
  return {
    label,
    own,
    problem: problem(),
    keybindingsConfigPath: serverConfig?.keybindingsConfigPath ?? "",
  };
}

function explain(problem: RelayProblem, label: string): string {
  const machine = label || mSource(msg("This machine"));
  switch (problem) {
    case "UNSUPPORTED":
      if (!isElectron)
        return mSource(msg("Tools reach the agent's machine only from the T3 desktop app."));
      return mSource(
        msg`Tools reach ${{ machine }} through its preview tunnel. In Settings, open Sharing & access, choose ${{ machine }}, and turn on Preview tunnel. If that setting is missing, the T3 on ${{ machine }} does not support it. If it says Managed by, that organization has turned it off for ${{ machine }}.`,
      );
    case "FORBIDDEN":
      return mSource(
        msg`Tools need to read files and operate terminals on ${{ machine }}, and this device's access to it does not allow that. Settings, Sharing & access, Permissions lists what it allows.`,
      );
    case "NOT_RUNNING":
      return mSource(msg`Start or update the Tools companion on ${{ machine }}.`);
    case "OFFLINE":
      return mSource(msg`${{ machine }} is not reachable. Try again once it reconnects.`);
    case "INVALID_THREAD":
      return mSource(msg("This thread is not available."));
  }
}

async function localRelay(signal: AbortSignal): Promise<unknown> {
  const response = await fetch("./studio-connect.json", { cache: "no-store", signal });
  const { url } = (await response.json()) as { url?: unknown };
  if (typeof url !== "string" || !/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/$/.test(url))
    return undefined;
  return (await call<{ relay?: unknown }>(url, "capabilities")).relay;
}

function previewBridge() {
  const bridge = window.desktopBridge?.preview;
  if (!bridge) throw new Error("Port forwarding needs the desktop app.");
  return bridge;
}

const connect = createRelayPool({
  machine: findMachine,
  async readFile(environmentId, input, signal) {
    const result = await runAtomCommand(
      appAtomRegistry,
      readBridgeFile,
      { environmentId: EnvironmentId.make(environmentId), input },
      { reportFailure: false, reportDefect: false, signal },
    );
    if (result._tag === "Failure") throw new Error("The file could not be read.");
    return result.value;
  },
  localRelay,
  ports: {
    list: async () => previewBridge().listPortForwards(),
    open: async (environmentId, port) =>
      previewBridge().forwardPort(EnvironmentId.make(environmentId), port),
    stop: async (environmentId, port) =>
      previewBridge().stopPortForward(EnvironmentId.make(environmentId), port),
    // Electron turns the tagged error into text.
    isSameMachine: (error) => String(error).includes("LoopbackTunnelSameMachineError"),
  },
  storage: () => localStorage,
  locks: navigator.locks,
  explain,
  fetch: (...request) => fetch(...request),
});

/**
 * Connects to the Tools companion on the thread's machine, or rejects with a `RelayError`. Handles
 * for threads on one machine share a connection. A handle reconnects when the next request follows
 * a failure, but it never sends a request twice.
 */
export function connectToolRelay(threadKey: string): Promise<ToolRelay> {
  return connect(threadKey);
}
