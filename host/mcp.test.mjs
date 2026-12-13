import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { companion, manifest } from "./test-fixture.mjs";

const launcher = fileURLToPath(new URL("./mcp.mjs", import.meta.url));

function client(t, f, extension = "alpha") {
  const child = spawn(
    process.execPath,
    [launcher, "--extension", extension, "--connection", f.connection],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  t.after(() => child.kill());
  const waiting = new Map();
  let output = "";
  createInterface({ input: child.stdout }).on("line", (line) => {
    output += line;
    const reply = JSON.parse(line);
    waiting.get(reply.id)?.(reply);
  });
  let next = 1;
  const request = (method, params) => {
    const id = next++;
    const reply = new Promise((resolve) => waiting.set(id, resolve));
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return reply;
  };
  return {
    request,
    call: async (name, args = {}) =>
      (await request("tools/call", { name, arguments: args })).result,
    raw: (line) => {
      const reply = new Promise((resolve) => waiting.set(null, resolve));
      child.stdin.write(line + "\n");
      return reply;
    },
    output: () => output,
  };
}

test("Agents reach declared tools only while the exact package is approved", async (t) => {
  const f = await companion(t, [manifest("alpha"), manifest("beta", { permissions: [] })]);
  let { url, ok, call, summary, session } = await f.open();
  const mcp = client(t, f);
  const init = await mcp.request("initialize", { protocolVersion: "2025-03-26" });
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.equal(init.result.serverInfo.name, "alpha");
  const newest = await mcp.request("initialize", { protocolVersion: "1999-01-01" });
  assert.equal(newest.result.protocolVersion, "2025-11-25");
  assert.deepEqual((await mcp.request("ping")).result, {});
  assert.equal((await mcp.request("resources/list")).error.code, -32601);
  assert.equal((await mcp.raw("{")).error.code, -32700);

  await session("alpha");
  assert.match((await mcp.request("tools/list")).error.message, /Approve MCP access/);
  const denied = await mcp.call("test_edit");
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /Approve MCP access/);
  const legacy = () => call("POST", "plugins/alpha/agent", { tool: "test_edit" });
  assert.deepEqual(
    [(await legacy()).status, (await legacy()).data.code],
    [403, "MCP_NOT_APPROVED"],
  );
  assert.equal((await call("GET", "mcp/beta/tools")).status, 404);

  const { digest } = await summary("alpha");
  const approve = (approved, value = digest) =>
    call("POST", "extensions/alpha/mcp", { approved, digest: value });
  assert.equal((await approve(true, "0".repeat(64))).status, 409);
  assert.equal((await approve(true)).data.mcpApproved, true);
  const { tools } = (await mcp.request("tools/list")).result;
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["test_read", "test_edit", "test_image", "test_fail"],
  );
  assert.deepEqual((await mcp.call("test_image")).content, [
    { type: "image", mimeType: "image/jpeg", data: "aW1hZ2U=" },
  ]);
  assert.deepEqual(await mcp.call("test_fail"), {
    isError: true,
    content: [{ type: "text", text: "This tool failed." }],
  });
  assert.match((await mcp.call("test_hidden")).content[0].text, /does not declare/);
  assert.equal(
    (await call("POST", "mcp/alpha/call", { name: "test_read", arguments: [] })).status,
    400,
  );

  // Edits run in arrival order, even when an earlier one takes longer.
  const results = await Promise.all([
    mcp.call("test_edit", { label: "1", wait: 200 }),
    mcp.call("test_edit", { label: "2" }),
    mcp.call("test_read", { label: "3" }),
  ]);
  assert.equal(JSON.parse(results[2].content[0].text).calls, "test_edit1 test_edit2 test_read3 ");
  assert.equal((await legacy()).data.name, "test_edit");

  assert.equal((await approve(false)).data.mcpApproved, false);
  assert.equal((await mcp.call("test_read")).isError, true);
  await approve(true);

  // Changed files need a new approval. A new address is picked up without restarting the client.
  await f.close();
  assert.match((await mcp.call("test_read")).content[0].text, /Open the Studio companion/);
  await appendFile(join(f.root, "plugins/alpha/server/index.mjs"), "\n// changed\n");
  ({ url, ok, call, summary } = await f.open());
  assert.equal((await summary("alpha")).mcpApproved, false);
  assert.equal((await mcp.call("test_read")).isError, true);
  assert.equal((await call("GET", "mcp/alpha/tools")).status >= 403, true);
  assert.ok(!mcp.output().includes(url.split("/")[3]));
  assert.equal((await readFile(f.connection, "utf8")).includes("/s/"), false);
  await ok("GET", "capabilities");
  await rm(f.connection);
  assert.match((await mcp.request("tools/list")).error.message, /Open the Studio companion/);
});
