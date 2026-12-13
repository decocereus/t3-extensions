import { HostError, describe } from "./errors.mjs";

// JSON-RPC over a process channel. The host allocates odd request IDs and the worker even ones.
export function createPeer({ first, send, handle }) {
  const pending = new Map();
  let next = first;
  let closed;

  function settle(id, error, result) {
    const call = pending.get(id);
    if (!call) return;
    pending.delete(id);
    clearTimeout(call.timer);
    if (error) call.reject(error);
    else call.resolve(result);
  }
  function post(message, failed = () => {}) {
    try {
      send({ jsonrpc: "2.0", ...message }, (error) => error && failed(error));
    } catch (error) {
      failed(error);
    }
  }
  return {
    call(method, params = {}, timeout = 0) {
      if (closed) return Promise.reject(closed);
      const id = next;
      next += 2;
      return new Promise((resolve, reject) => {
        const timer =
          timeout &&
          setTimeout(() => settle(id, new HostError(503, `No reply to ${method}.`)), timeout);
        pending.set(id, { resolve, reject, timer });
        post({ id, method, params }, () => settle(id, new HostError(503, "The worker is gone.")));
      });
    },
    async receive(message) {
      if (message?.jsonrpc !== "2.0" || !Number.isSafeInteger(message.id)) return;
      const { id, method, params, error, result } = message;
      if (typeof method !== "string") {
        if (!error) return settle(id, null, result);
        const { status, code } = error.data ?? {};
        return settle(id, new HostError(status ?? 400, error.message, code));
      }
      try {
        post({ id, result: (await handle(method, params ?? {})) ?? null });
      } catch (reason) {
        const { status, code, error: text } = describe(reason);
        post({ id, error: { code: -32000, message: text, data: { code, status } } });
      }
    },
    close(error) {
      closed ??= error;
      for (const id of [...pending.keys()]) settle(id, error);
    },
  };
}
