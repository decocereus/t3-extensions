// The desktop app's own sharing code between two real companions. One runs beside the agent, and the
// other has Studio open. Only the app's native parts are replaced: T3's file read, its port forward
// and the address of the companion on this computer.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { connect as dial, createServer } from "node:net";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { machines } from "./relay-fixture.mjs";
import { stripToolContext } from "./web/contextNote.ts";
import { createToolContexts } from "./web/contextShares.ts";
import { callStudio } from "./web/contextStudio.ts";
import { createRelayPool, threadHash } from "./web/toolRelayPool.ts";

const REMOTE_HOME = "/home/agent";
const REQUEST = "Make this shot shorter.";
const json = ({ status, data }) => {
  assert.equal(status, 200, JSON.stringify(data));
  return JSON.parse(data.content[0].text);
};
const range = async ({ clips }) => (await clips()).map(({ start, end }) => [start, end]);
// The text that shareScene() in plugins/studio/web/index.tsx gives the host.
const brief = (scene) =>
  `Studio shot 1 of 1 at 0.500s. Source 0.000–2.000s, frame at 0.500s. Use Studio tools with scene ${scene}. Preserve soundtracks unless asked to change them. My request: `;

/** T3's port forwards, as real TCP servers that also record what the agent's machine receives. */
function createPorts() {
  const open = new Map();
  const sockets = new Set();
  const sent = [];
  const key = (environmentId, port) => `${environmentId}:${port}`;
  const track = (socket, other) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => {
      sockets.delete(socket);
      other.destroy();
    });
  };
  const drop = () => sockets.forEach((socket) => socket.destroy());
  return {
    open,
    drop,
    sent: () => Buffer.concat(sent).toString(),
    bridge: {
      list: async () =>
        [...open.values()].map(({ environmentId, remotePort }) => ({ environmentId, remotePort })),
      async open(environmentId, remotePort) {
        const id = key(environmentId, remotePort);
        if (!open.has(id)) {
          const server = createServer((client) => {
            const target = dial(remotePort, "127.0.0.1");
            track(client, target);
            track(target, client);
            client.on("data", (chunk) => sent.push(chunk));
            client.pipe(target).pipe(client);
          });
          server.listen(0, "127.0.0.1");
          await once(server, "listening");
          open.set(id, { environmentId, remotePort, server });
        }
        return { localPort: open.get(id).server.address().port };
      },
      async stop(environmentId, remotePort) {
        const id = key(environmentId, remotePort);
        open.get(id)?.server.close();
        open.delete(id);
      },
      isSameMachine: () => false,
    },
    close() {
      for (const { server } of open.values()) server.close();
      drop();
    },
  };
}

async function setup(t) {
  // Runs before the companions close, because the client would otherwise try to reconnect.
  let close = () => {};
  t.after(() => close());
  const { machine } = await machines(t);
  const [agent, editor] = [await machine("agent"), await machine("editor")];
  const ports = createPorts();
  const saved = new Map();
  const secrets = [];
  const phases = [];
  /** The scene of every check that a share made, in order. */
  const checks = [];
  const connect = createRelayPool({
    machine: (id) =>
      ({
        remote: {
          label: "Agent box",
          own: false,
          keybindingsConfigPath: `${REMOTE_HOME}/.t3/userdata/keybindings.json`,
        },
        local: { label: "This Mac", own: true, keybindingsConfigPath: "" },
      })[id] ?? null,
    async readFile(id, { cwd, relativePath }) {
      assert.deepEqual(
        [id, cwd, relativePath],
        [
          "remote",
          REMOTE_HOME,
          `${REMOTE_HOME}/Library/Application Support/T3 Extensions/extensions/bridge.json`,
        ],
      );
      return { contents: await readFile(agent.bridgeFile, "utf8"), truncated: false };
    },
    localRelay: async () => (await editor.ok("GET", "capabilities")).relay,
    ports: ports.bridge,
    storage: () => ({ getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => saved.set(k, v) }),
    locks: navigator.locks,
    explain: (problem) => problem,
    fetch,
    lingerMs: 0,
  });
  const request = async (url, init) =>
    url === "./studio-connect.json"
      ? new Response(await readFile(editor.connection))
      : fetch(url, init);
  const contexts = createToolContexts({
    async studio(call, options) {
      const reply = await callStudio(request, call, options);
      if (options?.check) checks.push(call.arguments.scene);
      return reply;
    },
    connect,
    hash: threadHash,
    random(bytes) {
      const value = randomBytes(bytes).toString("hex");
      // Owners are 32 bytes, and aliases are 16.
      if (bytes === 32) secrets.push(value);
      return value;
    },
    now: Date.now,
    // The same timers, 50 times faster.
    wait: (ms, signal) => sleep(ms / 50, undefined, { signal }),
  });
  const phase = (thread) => contexts.get(thread).share?.phase;
  contexts.subscribe(() => phases.push(phase("remote:one")));
  close = () => {
    contexts.stopAll();
    ports.close();
  };
  const until = (check) => t.waitFor(check, { interval: 10, timeout: 15_000 });
  const becomes = (thread, expected) =>
    until(() => assert.equal(phase(thread), expected, JSON.stringify(contexts.get(thread))));
  return {
    agent,
    editor,
    ports,
    contexts,
    secrets,
    phases,
    until,
    becomes,
    /** Shares a scene as Ask agent does, and resolves once the agent can use it. */
    async share(thread, { scene }) {
      assert.equal(contexts.accept(thread, brief(scene), "studio"), true);
      await becomes(thread, "ready");
    },
    /** Sends a message. The agent learns its scene only from the note. */
    send(thread) {
      const text = contexts.annotate(thread, REQUEST, { view: true });
      assert.equal(stripToolContext(text), REQUEST);
      const note = text.slice(REQUEST.length);
      return { note, scene: /with scene ([0-9a-f]{32})\./.exec(note)?.[1] };
    },
    /**
     * Outlasts the delay that ends shares after a chat closes, which is as long as the wait between
     * two checks of one share. Other shares check on their own timers, so only this scene counts.
     */
    async twoChecks(thread, { scene }) {
      const count = () => checks.filter((checked) => checked === scene).length;
      const target = count() + 2;
      await until(() => assert.ok(count() >= target || phase(thread) !== "ready"));
      assert.equal(phase(thread), "ready", "the share outlasts the delay");
    },
  };
}

test("An agent on another machine edits only the shot its thread shared", async (t) => {
  const desk = await setup(t);
  const { agent, editor, ports, contexts } = desk;
  const own = await agent.scene("Agent project");
  const first = await editor.scene("First project");
  const second = await editor.scene("Second project");
  await agent.approve();
  await editor.approve();
  const edit = (scene, end) => agent.agent("studio_edit", { scene, end });

  const closeFirst = contexts.mount("remote:one", { viewId: "studio.main", visible: true });
  const closeSecond = contexts.mount("remote:two", { viewId: "studio.main", visible: true });
  await Promise.all([desk.share("remote:one", first), desk.share("remote:two", second)]);
  assert.equal(ports.open.size, 1, "both threads use one forward");
  const one = desk.send("remote:one");
  const two = desk.send("remote:two");
  assert.match(
    one.note,
    /shot 1 of 1 in Studio, at 0\.500s .*frame at 0\.500s\)\. Studio is open\./,
  );
  assert.match(one.note, /another machine/);
  assert.notEqual(one.scene, two.scene);

  assert.equal(
    json(await agent.agent("studio_scene", { scene: one.scene })).asset.id,
    first.asset.id,
  );
  json(await edit(one.scene, 1.5));
  json(await edit(two.scene, 1.25));
  assert.deepEqual(await range(first), [[0, 1.5]]);
  assert.deepEqual(await range(second), [[0, 1.25]]);
  assert.deepEqual(await range(own), [[0, 2]]);
  // The agent sees the shared frame, as Studio on the user's machine renders it.
  const frame = (await agent.agent("studio_frame", { scene: one.scene })).data.content;
  assert.deepEqual(
    frame,
    (await editor.agent("studio_frame", { scene: first.scene })).data.content,
  );
  assert.equal(frame[0].type, "image");
  // The scene's real name means nothing on the agent's machine.
  assert.equal((await edit(first.scene, 1)).data.code, "SCENE_NOT_SHARED");

  // An export stays with the user, so the agent gets its name and not its path.
  const exported = json(await agent.agent("studio_export", { scene: one.scene }));
  assert.equal(exported.exported, true);
  assert.match(exported.file, /^[^\\/]+\.mp4$/);

  // Hiding Studio to chat remounts the view. The same share keeps working.
  closeFirst();
  const closeHidden = contexts.mount("remote:one", { viewId: "studio.main", visible: false });
  await desk.twoChecks("remote:one", first);
  const hidden = desk.send("remote:one");
  assert.equal(hidden.scene, one.scene);
  assert.match(hidden.note, /Studio is hidden\./);
  json(await edit(one.scene, 1.4));
  assert.deepEqual(await range(first), [[0, 1.4]]);

  // A lost connection comes back with the same share.
  desk.phases.length = 0;
  ports.drop();
  await desk.until(() => assert.ok(desk.phases.includes("reconnecting")));
  await desk.becomes("remote:one", "ready");
  await desk.becomes("remote:two", "ready");
  json(await edit(one.scene, 1.3));
  assert.deepEqual(await range(first), [[0, 1.3]]);

  // Stop applies at once, and only to its own thread.
  contexts.stop("remote:one");
  assert.notEqual((await edit(one.scene, 0.5)).status, 200);
  await desk.until(async () => assert.equal((await edit(one.scene, 0.5)).data.code, "SHARE_ENDED"));
  assert.equal(desk.send("remote:one").scene, undefined);
  assert.deepEqual(await range(first), [[0, 1.3]]);
  json(await edit(two.scene, 1));
  assert.deepEqual(await range(second), [[0, 1]]);

  // Closing the last chat ends its share, and then the forward that Tools opened.
  closeSecond();
  await desk.until(async () => {
    // Only reads here, because an edit is still allowed until the share ends.
    const reply = await agent.agent("studio_scene", { scene: two.scene });
    assert.equal(reply.data.code, "SHARE_ENDED");
  });
  assert.equal((await edit(two.scene, 0.5)).data.code, "SHARE_ENDED");
  closeHidden();
  await desk.until(() => assert.equal(ports.open.size, 0));
  assert.deepEqual(await range(second), [[0, 1]]);

  const { token } = await agent.bridge();
  const hiddenFromAgent = [
    first.scene,
    second.scene,
    editor.secret(),
    (await editor.bridge()).token,
    dirname(editor.storeDir),
    "remote:one",
    "remote:two",
  ];
  const notes = one.note + two.note + hidden.note;
  for (const value of [
    ...hiddenFromAgent,
    ...desk.secrets,
    token,
    "127.0.0.1",
    first.project.id,
    first.asset.id,
  ])
    assert.ok(!notes.includes(value), `the note contains ${value}`);
  const sent = ports.sent();
  assert.ok(sent.includes(one.scene));
  for (const value of hiddenFromAgent)
    assert.ok(!sent.includes(value), `the agent's machine received ${value}`);
});

test("Withdrawn approval ends a share, and trying again needs a new message", async (t) => {
  const desk = await setup(t);
  const { agent, editor, contexts, ports } = desk;
  const thread = "remote:one";
  const open = await editor.scene("Project");
  await agent.approve();

  contexts.accept(thread, brief(open.scene), "studio");
  await desk.becomes(thread, "approval");
  assert.equal(contexts.get(thread).share.place, "here");
  await editor.approve();
  contexts.retry(thread);
  await desk.becomes(thread, "ready");
  const before = desk.send(thread);

  await editor.approve(false);
  assert.notEqual((await agent.agent("studio_edit", { scene: before.scene, end: 1 })).status, 200);
  await desk.becomes(thread, "approval");
  assert.equal(desk.send(thread).scene, undefined);
  await editor.approve();
  contexts.retry(thread);
  await desk.becomes(thread, "ready");
  const after = desk.send(thread);
  assert.notEqual(after.scene, before.scene);
  assert.equal(
    (await agent.agent("studio_edit", { scene: before.scene, end: 1 })).data.code,
    "SHARE_ENDED",
  );
  json(await agent.agent("studio_edit", { scene: after.scene, end: 1.5 }));
  assert.deepEqual(await range(open), [[0, 1.5]]);

  // An agent on this computer uses the same path without a forward.
  contexts.stop(thread);
  await desk.until(() => assert.equal(ports.open.size, 0));
  const near = await editor.scene("Near project");
  await desk.share("local:one", near);
  const local = desk.send("local:one");
  assert.doesNotMatch(local.note, /another machine/);
  assert.equal(ports.open.size, 0);
  json(await editor.agent("studio_edit", { scene: local.scene, end: 1 }));
  assert.deepEqual(await range(near), [[0, 1]]);
  assert.deepEqual(await range(open), [[0, 1.5]]);
});
