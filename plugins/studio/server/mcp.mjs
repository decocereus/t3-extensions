import * as NodeFSP from "node:fs/promises";
import * as NodeReadline from "node:readline";

const seconds = {
  type: "number",
  minimum: 0,
  description: "Timeline seconds, measured from the start of the cut.",
};
const scene = {
  type: "string",
  description: "Scene reference included by Studio's Ask agent action.",
};
function tool(name, description, properties = {}, required = [], readOnlyHint = true) {
  return {
    name,
    description,
    inputSchema: {
      type: "object",
      properties: { scene, ...properties },
      required: ["scene", ...required],
      additionalProperties: false,
    },
    annotations: { readOnlyHint, destructiveHint: !readOnlyHint, openWorldHint: false },
  };
}
const tools = [
  tool(
    "studio_timeline",
    "List the shared cut with one-based shot numbers, source and timeline bounds, and media IDs.",
  ),
  tool(
    "studio_batch",
    "Apply ordered clip operations atomically. Shot and move destination are one-based in the evolving list. Omitted shot uses the selection, which follows the last operation. Split at source seconds. Replace uses the entire named asset. Keep one shot.",
    {
      operations: {
        type: "array",
        minItems: 1,
        maxItems: 400,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["action"],
          properties: {
            action: {
              type: "string",
              enum: ["split", "duplicate", "remove", "move", "replace", "adjust"],
            },
            shot: { type: "integer", minimum: 1 },
            at: { type: "number" },
            to: { type: "integer", minimum: 1 },
            asset: { type: "string" },
            start: { type: "number" },
            end: { type: "number" },
            volume: { type: "number", minimum: 0, maximum: 1 },
          },
        },
      },
    },
    ["operations"],
    false,
  ),
  tool(
    "studio_undo",
    "Undo the most recent edit or batch from this scene if the cut is still current.",
    {},
    [],
    false,
  ),
  tool(
    "studio_scene",
    "Inspect the shared shot, its source asset, adjacent clips, and playhead at the moment of sharing.",
  ),
  tool(
    "studio_frame",
    "View a JPEG from the shared cut. Defaults to the exact shared timeline position.",
    { seconds },
  ),
  tool(
    "studio_edit",
    "Trim the shared shot or adjust its volume. Changes the timeline only, with undo in Studio.",
    {
      start: { type: "number", minimum: 0, description: "Source in point in seconds" },
      end: { type: "number", minimum: 0, description: "Source out point in seconds" },
      volume: { type: "number", minimum: 0, maximum: 1 },
    },
    [],
    false,
  ),
  tool(
    "studio_transport",
    "Queue playback in the Studio panel that shared this scene. For seek, supply timeline seconds.",
    { action: { type: "string", enum: ["play", "pause", "seek"] }, seconds },
    ["action"],
    false,
  ),
  tool(
    "studio_export",
    "Render a new MP4 only on explicit request. Optional from/to are timeline seconds with an exclusive end.",
    { from: seconds, to: seconds },
    [],
    false,
  ),
];

async function invoke(name, args) {
  if (!tools.some((t) => t.name === name) || typeof args?.scene !== "string")
    throw Error("Use the scene reference from Ask agent.");
  const file = new URL("../../../Frontend/studio-connect.json", import.meta.url);
  const connection = await NodeFSP.readFile(file, "utf8").catch(() => null);
  const url = connection && JSON.parse(connection).url;
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/$/.test(url))
    throw Error("Open the Studio companion and share a scene.");
  const response = await fetch(url + "agent", {
    method: "POST",
    redirect: "error",
    body: JSON.stringify({ ...args, tool: name }),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error);
  return {
    content: [
      result.image
        ? { type: "image", mimeType: "image/jpeg", data: result.image }
        : { type: "text", text: JSON.stringify(result) },
    ],
  };
}

async function handle({ id, method, params }) {
  if (id === undefined) return;
  const reply = (result, error) =>
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result, error }) + "\n");
  if (method === "initialize")
    return reply({
      protocolVersion: ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"].includes(
        params?.protocolVersion,
      )
        ? params.protocolVersion
        : "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "studio", version: "0.2.0" },
    });
  if (method === "ping") return reply({});
  if (method === "tools/list") return reply({ tools });
  if (method !== "tools/call")
    return reply(undefined, { code: -32601, message: "Method not found" });
  try {
    reply(await invoke(params.name, params.arguments));
  } catch (e) {
    reply({ isError: true, content: [{ type: "text", text: e.message }] });
  }
}
for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  try {
    const request = JSON.parse(line);
    // Arrival order matters for edits and playback. Do not block the transport on a long export.
    if (
      request.method === "tools/call" &&
      ["studio_edit", "studio_batch", "studio_undo", "studio_transport"].includes(
        request.params?.name,
      )
    )
      await handle(request);
    else void handle(request);
  } catch {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      }) + "\n",
    );
  }
}
