import { ExtensionError } from "./registry.mjs";

const DRAIN = 30_000;

// Coordinates saved state with running workers. Every change holds the store lock.
export function createLifecycle({ store, runtime }) {
  const missing = (id) =>
    new ExtensionError(`The extension "${id}" is not installed.`, "NOT_FOUND", 404);
  function describe(summary) {
    const jobs = store.readJobs(summary.id).length;
    if (!summary.enabled) return { ...summary, pendingJobs: jobs };
    const error = runtime.error?.(summary.id) ?? summary.error;
    const status = runtime.status(summary.id) ?? summary.status;
    return { ...summary, status, pendingJobs: jobs, ...(error && { error }) };
  }
  const summary = (id) => describe(store.get(id));
  const list = () => store.list().map(describe);
  function find(value) {
    const id = store.canonical(value);
    if (!id) throw missing(value);
    return id;
  }
  function checkDigest(digest) {
    if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))
      throw new ExtensionError("Send the digest of the version you reviewed.");
  }
  const busy = (id) =>
    new ExtensionError(
      `${store.get(id)?.name ?? id} has unfinished work. Finish or resolve it, then try again.`,
      "EXTENSION_BUSY",
      409,
    );
  async function working(id) {
    if (await runtime.busy(id)) return true;
    return (await runtime.pendingJobs(id)).some((job) => job.blocksLifecycle);
  }

  // Stops admitting work before the last check, so nothing starts between check and stop.
  async function quiesce(id, wait) {
    if (!wait && (await working(id))) throw busy(id);
    let idle = false;
    try {
      const result = await runtime.drain(id, wait ? DRAIN : 0);
      idle = !result?.busy && !(await working(id));
    } finally {
      // Activating a running worker ends its drain.
      if (!idle && runtime.status(id) === "draining") await runtime.activate(id);
    }
    if (!idle) throw busy(id);
  }
  async function halt(id) {
    await runtime.revokeSessions(id);
    await runtime.stop(id);
    // A view may have opened while the worker was stopping.
    await runtime.revokeSessions(id);
  }
  async function start(id) {
    try {
      await runtime.activate(id);
    } catch (error) {
      if (error.status) throw error;
      throw new ExtensionError(error.message, "WORKER_UNAVAILABLE", 503);
    }
  }
  // Puts the previous version back after a candidate fails to start.
  async function restore(tx, id) {
    await Promise.resolve(halt(id)).catch(() => {});
    tx.rollback();
    if (store.get(id)?.enabled) await runtime.activate(id).catch(() => {});
  }

  return {
    list,
    async install({ source, path, id, version }) {
      return describe(await store.install({ source, path, id, version }));
    },
    enable({ id: value, allowNative = false, digest }) {
      return store.transaction(async (tx) => {
        const id = find(value);
        checkDigest(digest);
        const before = store.get(id);
        if (before.source === "builtin" && !before.enabled) tx.refresh(id);
        const record = tx.verify(id, digest);
        const entry = tx.entry(id);
        const current = entry.source === record.source && entry.digest === digest;
        const native = record.manifest.trust === "native";
        const approved = tx.approved(record) || (native && allowNative === true);
        if (!approved)
          throw new ExtensionError(
            `${record.manifest.name} runs native code with your account's access. Approve this version first.`,
            "NATIVE_APPROVAL_REQUIRED",
            403,
          );
        tx.conflicts(record.manifest);
        if (before.enabled && current) {
          await start(id);
          return summary(id);
        }
        if (before.enabled) {
          await quiesce(id, false);
          await halt(id);
        }
        tx.stage(id, {
          source: record.source,
          version: record.version,
          enabled: true,
          digest,
          nativeApproval: native ? digest : null,
          mcpApproval: current ? entry.mcpApproval : null,
        });
        try {
          await start(id);
          tx.commit();
        } catch (error) {
          await restore(tx, id);
          throw error;
        }
        if (record.source === "installed") tx.prune(id, [record.version]);
        return summary(id);
      });
    },
    disable({ id: value, drain = false }) {
      return store.transaction(async (tx) => {
        const id = find(value);
        const entry = tx.entry(id);
        if (!entry.enabled) return summary(id);
        await quiesce(id, drain);
        await halt(id);
        tx.stage(id, { ...entry, enabled: false });
        tx.commit();
        return summary(id);
      });
    },
    reload({ id: value, drain = false }) {
      return store.transaction(async (tx) => {
        const id = find(value);
        const before = store.get(id);
        if (!before.enabled)
          throw new ExtensionError(`Enable ${before.name} first.`, "EXTENSION_DISABLED", 409);
        await quiesce(id, drain);
        await halt(id);
        // A bundled extension can change on disk. Installed files must still match.
        if (before.source === "builtin") tx.refresh(id);
        const { digest, enabled, name } = store.get(id);
        if (!enabled)
          throw new ExtensionError(
            `${name} changed. Review it, then enable it again.`,
            "NATIVE_APPROVAL_REQUIRED",
            403,
          );
        tx.verify(id, digest);
        tx.stage(id, { ...tx.entry(id), digest });
        // The files on disk are the only copy, so a failed start stays visible as an error.
        tx.commit();
        await start(id);
        return summary(id);
      });
    },
    uninstall({ id: value, drain = false }) {
      return store.transaction(async (tx) => {
        const id = find(value);
        if (store.get(id).source === "installed") {
          await quiesce(id, drain);
          await halt(id);
        }
        return tx.remove(id);
      });
    },
    approveMcp({ id: value, approved, digest }) {
      return store.transaction(async (tx) => {
        const id = find(value);
        if (typeof approved !== "boolean") throw new ExtensionError("Choose to approve or revoke.");
        const entry = tx.entry(id);
        if (approved) {
          checkDigest(digest);
          if (entry.digest !== digest)
            throw new ExtensionError(
              "This extension changed. Review the current version and try again.",
              "DIGEST_MISMATCH",
              409,
            );
          if (!store.get(id).contributes.mcp)
            throw new ExtensionError("This extension has no MCP tools.");
        }
        tx.stage(id, { ...entry, mcpApproval: approved ? digest : null });
        tx.commit();
        return summary(id);
      });
    },
    async execute({ command, projectId, args = {} }) {
      const owner = store
        .list()
        .find((item) => item.enabled && item.contributes.commands.some((c) => c.id === command));
      if (!owner) throw new ExtensionError("This command is not available.", "NOT_FOUND", 404);
      if (!args || typeof args !== "object" || Array.isArray(args))
        throw new ExtensionError("Command arguments must be an object.");
      const { view } = owner.contributes.commands.find((item) => item.id === command);
      // A command with a view only asks the host to show that view.
      if (view) return { view };
      return runtime.execute(owner.id, { command, projectId, args });
    },
  };
}
