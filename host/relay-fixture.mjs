// Runs real companions with the built-in Studio, each with its own library and store, as if on
// separate machines. Every file is temporary, and HOME points away from the user's own data.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { start } from "./server.mjs";

const studio = fileURLToPath(new URL("../plugins/studio", import.meta.url));
const hex = (bytes) => randomBytes(bytes).toString("hex");

export const share = () => ({ key: hex(32), scene: hex(16), owner: hex(32) });

/** Calls the relay as the trusted desktop client does. */
export async function relayCall({ port, token }, action, body, { signal, headers } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/v1/${token}/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
    redirect: "error",
    signal: signal ?? AbortSignal.timeout(30_000),
  });
  return { status: response.status, data: await response.json() };
}

export async function machines(t) {
  // Worker socket paths have a 104-byte limit on macOS.
  const dir = await realpath(await mkdtemp(join(tmpdir(), "t3r-")));
  const previous = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
  const open = [];
  t.after(async () => {
    try {
      await Promise.all(open.map((machine) => machine.close()));
    } finally {
      for (const [key, value] of Object.entries(previous))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      await rm(dir, { recursive: true, force: true });
    }
  });
  process.env.HOME = join(dir, "home");
  process.env.TMPDIR = join(dir, "t");
  for (const path of [process.env.HOME, process.env.TMPDIR]) await mkdir(path);
  const sample = join(dir, "sample.mp4");
  execFileSync("ffmpeg", [
    "-nostdin",
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=blue:s=160x90:d=2:r=15",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    sample,
  ]);

  async function machine(name) {
    const at = (...parts) => join(dir, name, ...parts);
    const [root, storeDir, connection] = [at("repo"), at("store"), at("connection.json")];
    for (const part of ["plugin.json", "server", "shared"])
      await cp(join(studio, part), join(root, "plugins/studio", part), { recursive: true });
    await mkdir(join(root, "plugins/studio/web/dist"), { recursive: true });
    await writeFile(join(root, "plugins/studio/web/dist/index.html"), "<!doctype html>");
    let server;
    let url;
    const self = {
      storeDir,
      connection,
      bridgeFile: join(storeDir, "bridge.json"),
      bridge: async () => JSON.parse(await readFile(self.bridgeFile, "utf8")),
      async open() {
        server = start(at("library"), connection, undefined, ["studio"], undefined, {
          storeDir,
          root,
        });
        await t.waitFor(() => assert.ok(existsSync(connection)), { timeout: 15_000 });
        ({ url } = JSON.parse(await readFile(connection, "utf8")));
      },
      async close() {
        if (!server) return;
        const closed = once(server, "close");
        server.close();
        server = undefined;
        await closed;
      },
      secret: () => url.split("/")[3],
      async api(method, path, body, headers) {
        const response = await fetch(url + path, {
          method,
          headers,
          body: body === undefined || body instanceof Buffer ? body : JSON.stringify(body),
        });
        const text = await response.text();
        return { status: response.status, data: text ? JSON.parse(text) : null };
      },
      async ok(...args) {
        const { status, data } = await self.api(...args);
        assert.ok(status < 300, `${args[0]} ${args[1]}: ${status} ${JSON.stringify(data)}`);
        return data;
      },
      async approve(approved = true) {
        const { extensions } = await self.ok("GET", "extensions");
        const { digest } = extensions.find((item) => item.id === "studio");
        return self.ok("POST", "extensions/studio/mcp", { approved, digest });
      },
      agent: (tool, args) => self.api("POST", "mcp/studio/call", { name: tool, arguments: args }),
      /** Creates a project with one imported video as its only shot, and shares that shot. */
      async scene(title) {
        const project = await self.ok("POST", "projects", { name: title });
        const asset = await self.ok(
          "POST",
          `project/${project.id}/plugins/studio/import/${title}.mp4`,
          await readFile(sample),
          { "Content-Type": "video/mp4" },
        );
        const session = await self.ok("POST", "sessions", {
          extensionId: "studio",
          viewId: "studio.main",
          projectId: project.id,
        });
        const rpc = async (method, route, data) =>
          (
            await self.ok("POST", `sessions/${session.sid}/rpc`, {
              method: "rpc",
              params: { method, route, data },
            })
          ).result;
        const state = await rpc("GET", "state/" + session.sid);
        const clip = { asset: asset.id, start: 0, end: 2, volume: 1 };
        const { revision } = await rpc("POST", "save", {
          revision: state.revision,
          cut: { ...state.cut, clips: [clip] },
        });
        const { scene } = await rpc("POST", "share", { time: 0.5, revision });
        const clips = async () => (await rpc("GET", "state/" + session.sid)).cut.clips;
        return { scene, clips, project, asset };
      },
    };
    open.push(self);
    await self.open();
    return self;
  }
  return { machine };
}
