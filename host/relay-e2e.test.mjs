// The agent runs beside one companion, and the scene is open in another. A small client stands in
// for the desktop app, which can reach both.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { machines, relayCall, share } from "./relay-fixture.mjs";

const text = ({ data }) => JSON.parse(data.content[0].text);

/** Passes calls from the agent's machine to one scene on the editor's machine, until stopped. */
function desktop(bridge, route, editor, scene) {
  const jobs = [];
  const stop = new AbortController();
  const done = (async () => {
    while (!stop.signal.aborted) {
      const reply = await relayCall(bridge, "poll", route, { signal: stop.signal }).catch(
        () => null,
      );
      if (reply?.status !== 200) return reply;
      const { job } = reply.data;
      if (!job) continue;
      jobs.push(job);
      assert.equal(job.arguments.scene, route.scene);
      const { status, data } = await editor.agent(job.name, { ...job.arguments, scene });
      const answer = status === 200 ? { result: data } : { error: data.error };
      const { scene: alias, owner } = route;
      const body = { scene: alias, owner, id: job.id, ...answer };
      assert.deepEqual(await relayCall(bridge, "finish", body), {
        status: 200,
        data: { ok: true },
      });
    }
  })();
  return { jobs, done, stop: () => (stop.abort(), done) };
}

test("An agent edits a scene that is open on another machine", async (t) => {
  const { machine } = await machines(t);
  const [agent, editor] = [await machine("agent"), await machine("editor")];
  // Each machine has its own cut, so an edit in the wrong one shows.
  const own = await agent.scene("Agent project");
  const open = await editor.scene("Editor project");
  assert.notEqual(own.project.id, open.project.id);
  await editor.approve();

  const bridge = await agent.bridge();
  assert.deepEqual(Object.keys(bridge).sort(), ["port", "token", "version"]);
  assert.equal((await stat(agent.bridgeFile)).mode & 0o777, 0o600);
  assert.match(bridge.token, /^[0-9a-f]{64}$/);
  assert.notEqual(bridge.token, agent.secret());
  assert.notEqual(bridge.token, (await editor.bridge()).token);
  assert.deepEqual((await agent.ok("GET", "capabilities")).relay, bridge);
  for (const { address, family, internal } of Object.values(networkInterfaces()).flat())
    if (family === "IPv4" && !internal)
      await assert.rejects(fetch(`http://${address}:${bridge.port}/`), /fetch failed/);

  // The agent's own machine must approve Studio before anyone can share with it.
  const route = share();
  const { scene, owner } = route;
  const early = await relayCall(bridge, "register", route);
  assert.deepEqual([early.status, early.data.code], [409, "MCP_NOT_APPROVED"]);
  await agent.approve();
  const unknown = await agent.agent("studio_scene", { scene });
  assert.deepEqual([unknown.status, unknown.data.code], [404, "SCENE_NOT_SHARED"]);
  assert.match(unknown.data.error, /another device/);
  assert.match(unknown.data.error, /ended/);

  assert.deepEqual((await relayCall(bridge, "register", route)).data, { ok: true });
  const client = desktop(bridge, route, editor, open.scene);
  assert.equal(text(await agent.agent("studio_scene", { scene })).asset.id, open.asset.id);
  const timeline = text(await agent.agent("studio_timeline", { scene }));
  assert.deepEqual([timeline.clips.length, timeline.clips[0].end], [1, 2]);
  const frame = (await agent.agent("studio_frame", { scene })).data.content[0];
  assert.deepEqual([frame.type, frame.mimeType], ["image", "image/jpeg"]);
  assert.equal(Buffer.from(frame.data, "base64").subarray(0, 2).toString("hex"), "ffd8");
  const edited = await agent.agent("studio_edit", { scene, start: 0.25, end: 1.5 });
  assert.equal(edited.status, 200);
  assert.deepEqual([(await open.clips())[0].start, (await open.clips())[0].end], [0.25, 1.5]);
  assert.equal((await own.clips())[0].end, 2);
  const refused = await agent.agent("studio_edit", { scene, end: 99 });
  assert.deepEqual([refused.status, refused.data.code], [400, "TOOL_FAILED"]);

  // Other scenes and tools keep their usual path.
  const local = await agent.agent("studio_edit", { scene: own.scene, end: 1 });
  assert.equal(local.status, 200);
  assert.equal((await own.clips())[0].end, 1);
  assert.equal((await open.clips())[0].end, 1.5);
  assert.equal((await agent.agent("studio_shell", { scene })).data.code, "UNKNOWN_TOOL");
  assert.deepEqual(
    client.jobs.map((job) => job.name),
    ["studio_scene", "studio_timeline", "studio_frame", "studio_edit", "studio_edit"],
  );

  // The machine with the project can withdraw its own approval.
  await editor.approve(false);
  const withdrawn = await agent.agent("studio_edit", { scene, end: 1 });
  assert.match(withdrawn.data.error, /Approve MCP access/);
  await editor.approve();

  // Revoking on the agent's machine ends the share at once, and approving again does not revive it.
  await agent.approve(false);
  assert.equal((await client.done).data.code, "MCP_NOT_APPROVED");
  assert.equal((await agent.agent("studio_scene", { scene })).data.code, "MCP_NOT_APPROVED");
  await agent.approve();
  assert.equal((await agent.agent("studio_scene", { scene })).data.code, "SHARE_ENDED");
  assert.equal((await relayCall(bridge, "register", route)).status, 409);
  assert.equal((await relayCall(bridge, "poll", { scene, owner })).status, 409);
  assert.equal((await open.clips())[0].end, 1.5);

  // Disabling Studio ends a new share too.
  const next = share();
  assert.equal((await relayCall(bridge, "register", next)).status, 200);
  const waiting = relayCall(bridge, "poll", next);
  await t.waitFor(async () =>
    assert.equal((await agent.api("POST", "extensions/studio/disable", {})).status, 200),
  );
  assert.equal((await waiting).data.code, "STUDIO_UNAVAILABLE");
  assert.equal((await relayCall(bridge, "register", share())).data.code, "STUDIO_UNAVAILABLE");
});

test("Stopping a companion takes its relay offline and leaves no private file", async (t) => {
  const { machine } = await machines(t);
  const agent = await machine("agent");
  await agent.approve();
  const first = await agent.bridge();
  const route = share();
  const binding = { libraryId: "library", projectId: "default", viewId: "studio.main" };
  assert.equal((await relayCall(first, "bind", { key: route.key, binding })).status, 200);
  assert.equal((await relayCall(first, "register", route)).status, 200);
  const delivered = relayCall(first, "poll", route);
  const call = agent.agent("studio_edit", { scene: route.scene, end: 1 }).catch(() => null);
  assert.equal((await delivered).data.job.name, "studio_edit");

  await agent.close();
  const lost = await call;
  if (lost) assert.equal(lost.data.code, "RESULT_UNKNOWN");
  assert.equal(existsSync(agent.bridgeFile), false);
  await assert.rejects(relayCall(first, "lookup", { keys: [] }), /fetch failed/);

  // A file from a crash is replaced. Shares end with the companion, and bindings stay.
  await writeFile(agent.bridgeFile, JSON.stringify(first));
  await agent.open();
  const second = await agent.bridge();
  assert.notEqual(second.token, first.token);
  assert.equal((await relayCall({ ...second, token: first.token }, "lookup", {})).status, 403);
  assert.equal((await relayCall(second, "poll", route)).data.code, "SHARE_ENDED");
  assert.equal(
    (await agent.agent("studio_edit", { scene: route.scene, end: 1 })).data.code,
    "SCENE_NOT_SHARED",
  );
  assert.deepEqual((await relayCall(second, "lookup", { keys: [route.key] })).data, {
    bindings: { [route.key]: binding },
  });
});
