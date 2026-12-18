// What a tool thread tells its agent, and how a shared Studio shot reaches it. The relay, Studio and
// the companion are fakes here. connected-editor-e2e.test.mjs runs the same code against real ones.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { parseStudioBrief, stripToolContext, studioShot, viewNote } from "./web/contextNote.ts";
import { createToolContexts } from "./web/contextShares.ts";
import { STUDIO_TOOLS, readLibrary, resolveCall, toolState } from "./web/contextStudio.ts";

const SCENE = "0123456789abcdef0123456789abcdef";
const THREAD = "local:thread-1";
const OTHER = "local:thread-2";
const REQUEST = "Make this shot shorter.";
const BINDING = { libraryId: "lib-1", projectId: "project-1", viewId: "studio.main" };
const brief = (scene = SCENE) =>
  `Studio shot 2 of 3 at 1.500s. Source 0.000–2.000s, frame at 0.500s. Use Studio tools with scene ${scene}. Preserve soundtracks unless asked to change them. My request: `;
const sceneIn = (text) => /with scene ([0-9a-f]{32})\./.exec(text)?.[1];
const LIBRARY = {
  libraryId: "lib-1",
  projects: ["project-1"],
  extensions: [{ ids: ["studio"], views: ["studio.main"], enabled: true, agents: true }],
};

/** A relay that records requests. `deliver` hands the next poll a job from the agent. */
function fakeRelay({ remote = false, label = "This Mac" } = {}) {
  const requests = [];
  const jobs = [];
  let released = 0;
  return {
    requests,
    jobs,
    released: () => released,
    actions: () => requests.map(([action]) => action),
    connect: async () => ({
      remote,
      label,
      async request(action, body, signal) {
        requests.push([action, body]);
        if (action === "poll") {
          for (let i = 0; i < 20 && !jobs.length; i++) await sleep(2, undefined, { signal });
          return { job: jobs.shift() ?? null };
        }
        return { ok: true };
      },
      release: () => void released++,
    }),
  };
}

function setup(t, overrides = {}) {
  const relay = overrides.relay ?? fakeRelay();
  const studioCalls = [];
  const bindings = new Map([[THREAD, BINDING]]);
  let skew = 0;
  let aliases = 0;
  const contexts = createToolContexts({
    async studio(call) {
      studioCalls.push(call);
      if (call.arguments.scene !== SCENE)
        throw Object.assign(new Error("Unknown scene."), { status: 404, code: "NOT_FOUND" });
      return { content: [{ type: "text", text: JSON.stringify({ name: call.name }) }] };
    },
    connect: relay.connect,
    hash: async () => "f".repeat(64),
    // Aliases count up, so each run of a share has its own.
    random: (bytes) => (bytes === 16 ? (++aliases).toString(16).padStart(32, "a") : "b".repeat(64)),
    now: () => Date.now() + skew,
    wait: (ms, signal) => sleep(ms / 100, undefined, { signal }),
    binding: (key) => bindings.get(key) ?? null,
    remote: () => overrides.remote ?? false,
    library: overrides.library ?? (async () => LIBRARY),
  });
  t.after(() => contexts.stopAll());
  const phase = (key = THREAD) => contexts.get(key).share?.phase;
  const until = (check) => t.waitFor(check, { interval: 5, timeout: 5_000 });
  return {
    contexts,
    relay,
    studioCalls,
    bindings,
    phase,
    until,
    becomes: (expected, key = THREAD) =>
      until(() => assert.equal(phase(key), expected, JSON.stringify(contexts.get(key)))),
    later: (ms) => (skew += ms),
    send: (key = THREAD, text = REQUEST, view = true) => contexts.annotate(key, text, { view }),
    async share(key = THREAD) {
      assert.equal(contexts.accept(key, brief(), "studio"), true);
      await until(() => assert.equal(phase(key), "ready"));
    },
  };
}

test("only Studio's own brief starts a share", (t) => {
  const { contexts } = setup(t);
  assert.equal(contexts.accept(THREAD, brief(), "clips"), false);
  assert.equal(contexts.accept(THREAD, brief(), undefined), false);
  assert.equal(contexts.accept(THREAD, brief() + "and more", "studio"), false);
  assert.equal(contexts.accept(THREAD, brief().replace("scene ", "scene ../"), "studio"), false);
  assert.equal(contexts.get(THREAD).share, null);
  assert.equal(parseStudioBrief(brief().replace("shot 2 of 3", "shot 4 of 3")), null);
  assert.deepEqual(parseStudioBrief(brief()), {
    shot: 2,
    count: 3,
    time: 1.5,
    start: 0,
    end: 2,
    frame: 0.5,
    scene: SCENE,
  });
});

test("on the same machine the agent gets a revocable alias, never the scene", async (t) => {
  const s = setup(t);
  const close = s.contexts.mount(THREAD, { viewId: "studio.main", visible: true });
  t.after(close);
  await s.share();
  assert.equal(s.contexts.get(THREAD).share.remote, false);
  const text = s.send();
  const alias = sceneIn(text);
  assert.ok(alias && alias !== SCENE);
  assert.ok(!text.includes(SCENE));
  assert.equal(stripToolContext(text), REQUEST);
  const register = s.relay.requests.find(([action]) => action === "register")[1];
  assert.equal(register.scene, alias);
  assert.match(register.owner, /^[0-9a-f]{64}$/);
  assert.ok(!text.includes(register.owner));

  // The agent's call reaches Studio with the real scene. A call with the scene itself does not.
  s.relay.jobs.push({ id: "job-1", name: "studio_timeline", arguments: { scene: alias } });
  s.relay.jobs.push({ id: "job-2", name: "studio_timeline", arguments: { scene: SCENE } });
  s.relay.jobs.push({ id: "job-3", name: "studio_delete_everything", arguments: { scene: alias } });
  s.relay.jobs.push({
    id: "job-4",
    name: "studio_frame",
    arguments: { scene: alias, seconds: "/etc/passwd" },
  });
  await s.until(() => assert.equal(s.relay.requests.filter(([a]) => a === "finish").length, 4));
  const finished = Object.fromEntries(
    s.relay.requests.filter(([a]) => a === "finish").map(([, body]) => [body.id, body]),
  );
  assert.deepEqual(finished["job-1"].result.content[0], {
    type: "text",
    text: '{"name":"studio_timeline"}',
  });
  assert.match(finished["job-2"].error, /latest shared shot/);
  assert.match(finished["job-3"].error, /does not share that tool/);
  assert.match(finished["job-4"].error, /not valid/);
  const real = s.studioCalls.filter((call) => call.name !== "studio_scene");
  assert.deepEqual(real, [{ name: "studio_timeline", arguments: { scene: SCENE } }]);

  // Stopping revokes the alias, and the next message no longer carries it.
  s.contexts.stop(THREAD);
  await s.until(() => assert.ok(s.relay.actions().includes("revoke")));
  const revoke = s.relay.requests.find(([action]) => action === "revoke")[1];
  assert.deepEqual(revoke, { scene: alias, owner: register.owner });
  assert.ok(!sceneIn(s.send()));
  await s.until(() => assert.equal(s.relay.released(), 1));
});

test("switching the thread to another project ends the share before the next send", async (t) => {
  const s = setup(t);
  t.after(s.contexts.mount(THREAD, { viewId: "studio.main", visible: true }));
  await s.share();
  s.bindings.set(THREAD, { ...BINDING, projectId: "project-2" });
  // The send itself notices, even before the saved tools report the change.
  const text = s.send();
  assert.equal(sceneIn(text), undefined);
  assert.equal(stripToolContext(text), REQUEST);
  assert.equal(s.phase(), "switched");
  assert.equal(s.contexts.get(THREAD).share.canRetry, false);
  s.contexts.retry(THREAD);
  assert.equal(s.phase(), "switched");
  await s.until(() => assert.ok(s.relay.actions().includes("revoke")));
});

test("removing the tool from the thread stops sharing and drops the note", async (t) => {
  const s = setup(t);
  t.after(s.contexts.mount(THREAD, { viewId: "studio.main", visible: true }));
  await s.share();
  s.bindings.delete(THREAD);
  s.contexts.follow();
  await s.until(() => assert.equal(s.contexts.get(THREAD).share, null));
  assert.ok(s.relay.actions().includes("revoke"));
  assert.equal(s.send(), REQUEST);
});

test("an expired share is never sent, and a new run gets a new alias", async (t) => {
  const s = setup(t);
  t.after(s.contexts.mount(THREAD, { viewId: "studio.main", visible: true }));
  await s.share();
  const first = sceneIn(s.send());
  s.later(60 * 60_000);
  assert.equal(sceneIn(s.send()), undefined);
  await s.becomes("expired");
  assert.equal(s.contexts.get(THREAD).share.canRetry, false);

  // A fresh Ask agent replaces it with another alias.
  s.later(-60 * 60_000);
  assert.equal(s.contexts.accept(THREAD, brief(), "studio"), true);
  await s.becomes("ready");
  const second = sceneIn(s.send());
  assert.ok(second && second !== first);
});

test("a delayed send or a queued edit keeps a shot's note only while that shot is shared", async (t) => {
  const s = setup(t);
  t.after(s.contexts.mount(THREAD, { viewId: "studio.main", visible: true }));
  await s.share();
  const first = s.send().slice(REQUEST.length);
  assert.ok(sceneIn(first));
  assert.equal(s.contexts.keep(THREAD, first), first);
  // Another thread, a note with an unknown alias and text that is not a note all go out bare.
  assert.equal(s.contexts.keep(OTHER, first), "");
  assert.equal(s.contexts.keep(THREAD, first.replace(sceneIn(first), "e".repeat(32))), "");
  assert.equal(s.contexts.keep(THREAD, first + " "), "");
  assert.equal(s.contexts.keep(THREAD, "\n\n<tool_context>\nanything\n</tool_context>"), "");

  // A newer shot leaves the sent one live, and the kept note still names the sent one.
  assert.equal(s.contexts.accept(THREAD, brief(), "studio"), true);
  await s.becomes("ready");
  const second = s.send().slice(REQUEST.length);
  assert.notEqual(sceneIn(second), sceneIn(first));
  assert.equal(s.contexts.keep(THREAD, first), first);
  assert.equal(s.contexts.keep(THREAD, second), second);

  // A shot that is not confirmed lately is not sent.
  s.later(40_000);
  assert.equal(s.contexts.keep(THREAD, second), "");
  s.later(-40_000);
  assert.equal(s.contexts.keep(THREAD, second), second);

  // Switching the thread to another project ends both, so neither is kept and none replaces them.
  s.bindings.set(THREAD, { ...BINDING, projectId: "project-2" });
  assert.equal(s.contexts.keep(THREAD, first), "");
  assert.equal(s.contexts.keep(THREAD, second), "");
  assert.equal(s.phase(), "switched");
});

test("a stopped or expired shot is not kept, and a tool note needs the tool still linked", async (t) => {
  const s = setup(t);
  t.after(s.contexts.mount(THREAD, { viewId: "studio.main", visible: true }));
  await s.share();
  const shared = s.send().slice(REQUEST.length);
  s.later(60 * 60_000);
  assert.equal(s.contexts.keep(THREAD, shared), "");
  await s.becomes("expired");
  s.later(-60 * 60_000);
  assert.equal(s.contexts.keep(THREAD, shared), "");

  assert.equal(s.contexts.accept(THREAD, brief(), "studio"), true);
  await s.becomes("ready");
  const again = s.send().slice(REQUEST.length);
  assert.equal(s.contexts.keep(THREAD, again), again);
  s.contexts.stop(THREAD);
  assert.equal(s.contexts.keep(THREAD, again), "");

  const view = s.send().slice(REQUEST.length);
  assert.equal(stripToolContext(REQUEST + view), REQUEST);
  assert.equal(sceneIn(view), undefined);
  assert.equal(s.contexts.keep(THREAD, view), view);
  s.bindings.delete(THREAD);
  assert.equal(s.contexts.keep(THREAD, view), "");
  assert.equal(s.contexts.keep(THREAD, ""), "");
});

test("a chat that cannot share gets the shot without its scene", () => {
  const shot = studioShot(brief());
  assert.deepEqual(shot, { shot: 2, count: 3, time: 1.5, start: 0, end: 2 });
  assert.ok(!JSON.stringify(shot).includes(SCENE));
  assert.ok(Object.values(shot).every(Number.isFinite));
  assert.equal(studioShot(brief() + "and more"), null);
  assert.equal(studioShot("Use Studio tools with scene " + SCENE), null);
});

test("a dropped connection stops the alias from being sent until it is back", async (t) => {
  let fail = false;
  const relay = fakeRelay();
  const connect = relay.connect;
  relay.connect = async (key) => {
    const handle = await connect(key);
    return {
      ...handle,
      async request(action, body, signal) {
        if (fail && action === "poll")
          throw Object.assign(new Error("Lost at http://127.0.0.1:9999/secret"), { status: 503 });
        return handle.request(action, body, signal);
      },
    };
  };
  const s = setup(t, { relay });
  t.after(s.contexts.mount(THREAD, { viewId: "studio.main", visible: true }));
  await s.share();
  fail = true;
  await s.becomes("reconnecting");
  assert.equal(sceneIn(s.send()), undefined);
  fail = false;
  await s.becomes("ready");
  assert.ok(sceneIn(s.send()));
});

test("Studio that refuses the scene asks for approval, and Try again recovers", async (t) => {
  let allowed = false;
  const s = setup(t);
  // Studio here refuses until the user allows agents.
  const contexts = createToolContexts({
    async studio(call) {
      if (!allowed)
        throw Object.assign(new Error("Allow agents in Extensions."), {
          status: 403,
          code: "MCP_NOT_APPROVED",
        });
      return { content: [{ type: "text", text: call.name }] };
    },
    connect: s.relay.connect,
    hash: async () => "f".repeat(64),
    random: (bytes) => "c".repeat(bytes * 2),
    now: Date.now,
    wait: (ms, signal) => sleep(ms / 100, undefined, { signal }),
  });
  t.after(() => contexts.stopAll());
  contexts.accept(THREAD, brief(), "studio");
  await s.until(() => assert.equal(contexts.get(THREAD).share?.phase, "approval"));
  const view = contexts.get(THREAD).share;
  assert.equal(view.canRetry, true);
  assert.equal(view.place, "here");
  assert.equal(contexts.annotate(THREAD, REQUEST, { view: true }), REQUEST);
  allowed = true;
  contexts.retry(THREAD);
  await s.until(() => assert.equal(contexts.get(THREAD).share?.phase, "ready"));
});

test("an unrelated or ordinary chat gets no context", async (t) => {
  const s = setup(t);
  t.after(s.contexts.mount(THREAD, { viewId: "studio.main", visible: true }));
  t.after(s.contexts.mount(OTHER, { viewId: undefined, visible: true }));
  await s.share();
  assert.equal(s.send(OTHER), REQUEST);
  assert.equal(s.contexts.get(OTHER).share, null);
  // A chat that never mounted, a slash command and an empty message stay as they are.
  assert.equal(s.send("local:never"), REQUEST);
  assert.equal(s.send(THREAD, "/model opus"), "/model opus");
  // A side chat that shows no tool says nothing about it, even on a linked thread.
  s.contexts.stop(THREAD);
  const side = setup(t);
  t.after(side.contexts.mount(THREAD, { viewId: undefined, visible: true }));
  assert.equal(side.send(), REQUEST);
});

test("the tool note says what is known, and nothing when the user opts out", async (t) => {
  const s = setup(t, { remote: true });
  t.after(s.contexts.mount(THREAD, { viewId: "studio.main", visible: false }));
  assert.equal(s.send(THREAD, REQUEST, false), REQUEST);
  // The first read is still running, so the note only says what the chat itself shows.
  const first = s.send();
  assert.equal(first.slice(REQUEST.length), viewNote({ name: "Studio", visible: false }));
  await sleep(5);
  const text = s.send();
  assert.equal(stripToolContext(text), REQUEST);
  const note = text.slice(REQUEST.length);
  assert.match(note, /^\n\n<tool_context>\nStudio is linked to, but hidden in, this chat\./);
  assert.match(note, /another machine than yours\./);
  assert.match(note, /Its project is available\./);
  assert.match(note, /The user allows agents to use it\./);
  for (const secret of ["lib-1", "project-1", "studio.main"])
    assert.ok(!note.includes(secret), secret);
  assert.doesNotMatch(note.replace("</tool_context>", ""), /[\\/]/);

  // Old facts are left out rather than guessed.
  s.later(10 * 60_000);
  const stale = s.send().slice(REQUEST.length);
  assert.equal(stale, viewNote({ name: "Studio", visible: false }));
});

test("the tool note reflects a missing project, a disabled tool and a stopped companion", async () => {
  const binding = BINDING;
  assert.deepEqual(toolState(null, binding), { project: "offline" });
  assert.deepEqual(toolState({ ...LIBRARY, libraryId: "lib-2" }, binding), { project: "missing" });
  assert.deepEqual(toolState({ ...LIBRARY, projects: [] }, binding), { project: "missing" });
  const off = { ...LIBRARY, extensions: [{ ...LIBRARY.extensions[0], enabled: false }] };
  assert.deepEqual(toolState(off, binding), { project: "off" });
  const denied = { ...LIBRARY, extensions: [{ ...LIBRARY.extensions[0], agents: false }] };
  assert.deepEqual(toolState(denied, binding), { project: "ready", access: false });
  // An extension id still finds the tool when the view is named by it.
  assert.deepEqual(toolState(LIBRARY, { ...binding, viewId: "studio" }), {
    project: "ready",
    access: true,
  });

  for (const facts of [
    { name: "Studio", visible: true },
    { name: "Studio", visible: true, remote: false, project: "missing" },
    { name: "Clips", visible: false, remote: true, project: "off", access: true },
    { name: "A tool", visible: true, project: "offline" },
    { name: "Studio", visible: true, remote: false, project: "ready", access: false },
  ]) {
    const note = viewNote(facts);
    assert.equal(stripToolContext(REQUEST + note), REQUEST, note);
    // Access is stated only for a tool that is ready.
    assert.equal(/allow/.test(note), facts.project === "ready", note);
  }
});

test("only an exact note at the very end is removed", () => {
  const note = viewNote({
    name: "Studio",
    visible: true,
    remote: true,
    project: "ready",
    access: true,
  });
  assert.equal(stripToolContext(REQUEST + note + " "), REQUEST + note + " ");
  assert.equal(stripToolContext(note + REQUEST), note + REQUEST);
  assert.equal(
    stripToolContext(REQUEST + note.replace("available", "gone")),
    REQUEST + note.replace("available", "gone"),
  );
  assert.equal(stripToolContext(REQUEST + note + note), REQUEST + note);
  assert.equal(stripToolContext("  " + REQUEST + "\n" + note), "  " + REQUEST + "\n");
  // The note from before "Do not show this scene to the user." still hides.
  const older =
    "\n\n<tool_context>\nThe user shared shot 1 of 1 in Studio, at 0.500s in the cut (source 0.000s to 2.000s, frame at 0.500s). Studio is open.\n" +
    `To look at it or change it, call the Studio tools with scene ${SCENE}. Change the cut only if this message asks for it, and keep soundtracks unless asked.\n</tool_context>`;
  assert.equal(stripToolContext(REQUEST + older), REQUEST);
});

test("the companion's library is read without names or paths", async () => {
  const URL_ = "http://127.0.0.1:4100/" + "a".repeat(64) + "/";
  const request = async (url) => {
    if (url === "./studio-connect.json") return Response.json({ url: URL_ });
    assert.equal(url, URL_ + "projects");
    return Response.json({
      libraryId: "lib-1",
      revision: 3,
      projects: [{ id: "project-1", name: "Secret film", path: "/Users/me/Secret film" }],
      extensions: [
        {
          id: "studio",
          aliases: ["s"],
          enabled: true,
          mcpApproved: true,
          contributes: { views: [{ id: "studio.main", title: "Studio" }] },
        },
      ],
    });
  };
  const library = await readLibrary(request);
  assert.deepEqual(library, {
    libraryId: "lib-1",
    projects: ["project-1"],
    extensions: [{ ids: ["studio", "s"], views: ["studio.main"], enabled: true, agents: true }],
  });
  assert.equal(await readLibrary(async () => Response.json({ url: "http://evil.example/" })), null);
  assert.equal(
    await readLibrary(async () => {
      throw new Error("offline");
    }),
    null,
  );
});

test("the shared tools match Studio's MCP tools", async () => {
  const tools = JSON.parse(
    await readFile(new URL("../plugins/studio/server/tools.json", import.meta.url)),
  );
  assert.deepEqual(Object.keys(STUDIO_TOOLS).sort(), tools.map(({ name }) => name).sort());
  for (const { name, inputSchema } of tools) {
    const own = Object.keys(inputSchema.properties)
      .filter((key) => key !== "scene")
      .sort();
    assert.deepEqual(Object.keys(STUDIO_TOOLS[name]).sort(), own, name);
  }
  assert.throws(
    () => resolveCall({ name: "constructor", arguments: { scene: "x" } }, "x", SCENE),
    /does not share/,
  );
});
