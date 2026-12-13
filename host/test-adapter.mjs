import { HostError } from "./errors.mjs";

// Runs injected plugins inside the test process. Production always uses the supervisor.
// Set `mcpApproved: true` on a plugin entry to allow its agent route.
export function createTestRuntime({ library, plugins, generationCli }) {
  const active = new Map();
  const instances = () => [...active.values()].flatMap((open) => [...open.values()]);
  const busy = () => instances().some((instance) => instance.busy?.());

  function open(projectId, id) {
    const plugin = plugins.get(id);
    if (!plugin) throw Error("Plugin unavailable");
    const opened = active.get(projectId) ?? new Map();
    if (!opened.has(id)) {
      const project = library.entries().find((item) => item.id === projectId);
      if (!project) throw Error("Choose an existing project.");
      const value = plugin.open({
        project,
        generationCli,
        busy,
        peers: () => [...active.values()].flatMap((item) => (item.has(id) ? [item.get(id)] : [])),
        // A handoff never takes a destination path or project ID from the client.
        deliver: (to, resource) => {
          const receiver = open(projectId, to);
          if (!receiver.receive) throw Error("Destination cannot receive files");
          return receiver.receive(resource);
        },
      });
      opened.set(id, value);
      active.set(projectId, opened);
    }
    return opened.get(id);
  }
  const summaries = () =>
    [...plugins].map(([id, plugin]) => ({
      id,
      name: plugin.name ?? id,
      enabled: true,
      status: "idle",
      mcpApproved: plugin.mcpApproved === true,
      contributes: plugin.contributes ?? {},
    }));
  return {
    list: summaries,
    revision: () => 1,
    legacy: [...plugins].find(([, plugin]) => plugin.legacyRoutes)?.[0],
    enabled: (id) => plugins.has(id),
    anyBusy: busy,
    start() {
      for (const project of library.entries())
        for (const [id, plugin] of plugins)
          if (plugin.shouldResume?.(project)) open(project.id, id);
    },
    handle({ id, projectId, parts, req, res, reply, read }) {
      const [route, item, file] = parts;
      if (route === "agent" && !plugins.get(id).mcpApproved)
        throw new HostError(403, "Approve MCP access first.", "MCP_NOT_APPROVED");
      return open(projectId, id).handle({ req, res, reply, read, route, id: item, file });
    },
    close() {
      for (const instance of instances()) instance.stop?.();
    },
  };
}
