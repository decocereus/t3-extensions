const codes = {
  400: "INVALID_REQUEST",
  403: "DENIED",
  404: "NOT_FOUND",
  405: "METHOD_NOT_ALLOWED",
  409: "CONFLICT",
  413: "TOO_LARGE",
  416: "RANGE_NOT_SATISFIABLE",
  426: "INCOMPATIBLE_PROTOCOL",
  503: "WORKER_UNAVAILABLE",
};

export class HostError extends Error {
  constructor(status, message, code = codes[status] ?? "INVALID_REQUEST") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const usable = (status) => Number.isInteger(status) && status >= 400 && status <= 599;

// Errors raised by plugins and Node carry no HTTP status. They keep the old 400 response.
export function describe(error, secrets = []) {
  const status = usable(error?.status) ? error.status : 400;
  const known = usable(error?.status) && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.code ?? "");
  let message = String(error?.message || "The request failed.").slice(0, 2000);
  for (const secret of secrets) message = message.replaceAll(secret, "[redacted]");
  return { status, error: message, code: known ? error.code : (codes[status] ?? codes[400]) };
}
