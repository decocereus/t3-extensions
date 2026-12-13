// Connects an agent's stdio MCP client to one extension in the running companion.
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    extension: { type: "string", default: "studio" },
    connection: {
      type: "string",
      default: fileURLToPath(new URL("../Frontend/studio-connect.json", import.meta.url)),
    },
  },
});
const versions = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const readOnly = new Set();

// Reads the file every time, because each companion start publishes a new address.
async function request(route, body) {
  const file = await readFile(values.connection, "utf8").catch(() => "{}");
  let url;
  try {
    ({ url } = JSON.parse(file));
  } catch {
    url = undefined;
  }
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/$/.test(url ?? ""))
    throw Error("Open the Studio companion first.");
  let response;
  try {
    response = await fetch(url + "mcp/" + encodeURIComponent(values.extension) + "/" + route, {
      method: body ? "POST" : "GET",
      redirect: "error",
      body: body && JSON.stringify(body),
    });
  } catch {
    // Fetch errors can contain the private address.
    throw Error("The companion did not answer. Open it and try again.");
  }
  const result = await response.json().catch(() => null);
  if (!response.ok) throw Error(result?.error ?? "The companion refused this request.");
  return result;
}
async function listTools() {
  const { tools } = await request("tools");
  readOnly.clear();
  for (const tool of tools) if (tool.annotations?.readOnlyHint) readOnly.add(tool.name);
  return { tools };
}

async function handle({ id, method, params }) {
  if (id === undefined) return;
  const reply = (result, error) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result, error }) + "\n");
  if (method === "initialize")
    return reply({
      protocolVersion: versions.includes(params?.protocolVersion)
        ? params.protocolVersion
        : versions.at(-1),
      capabilities: { tools: {} },
      serverInfo: { name: values.extension, version: "1.0.0" },
    });
  if (method === "ping") return reply({});
  if (!["tools/list", "tools/call"].includes(method))
    return reply(undefined, { code: -32601, message: "Method not found" });
  try {
    if (method === "tools/list") return reply(await listTools());
    reply(await request("call", { name: params?.name, arguments: params?.arguments ?? {} }));
  } catch (error) {
    if (method === "tools/list") return reply(undefined, { code: -32000, message: error.message });
    reply({ isError: true, content: [{ type: "text", text: error.message }] });
  }
}

// Arrival order matters for edits and playback. Reads and long exports do not block the transport.
const ordered = ({ method, params }) =>
  method === "tools/call" && !readOnly.has(params?.name) && !/_export$/.test(params?.name ?? "");

for await (const line of createInterface({ input: process.stdin })) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    message = null;
  }
  if (!message || typeof message !== "object") {
    const error = { code: -32700, message: "Parse error" };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error }) + "\n");
    continue;
  }
  if (ordered(message)) await handle(message);
  else void handle(message);
}
