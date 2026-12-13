import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";

const base = "http://127.0.0.1:4000/s/token/resource/";
let copies = 0;

/** Loads a fresh SDK inside a fake sandboxed page. `host` is the other end of the message port. */
async function page(
  t,
  { nonce = "n-1_A", embedded = true, fetch: upload, visibilityState = "visible", media = [] } = {},
) {
  const styles = new Map();
  const classes = new Set();
  const posted = [];
  const docListeners = new Map();
  const addDocListener = (type, listener, capture = false) => {
    const key = `${type}:${Boolean(capture)}`;
    if (!docListeners.has(key)) docListeners.set(key, new Set());
    docListeners.get(key).add(listener);
  };
  const removeDocListener = (type, listener, capture = false) => {
    docListeners.get(`${type}:${Boolean(capture)}`)?.delete(listener);
  };
  const dispatchDoc = (type, event = {}, capture = false) => {
    for (const listener of docListeners.get(`${type}:${Boolean(capture)}`) ?? []) listener(event);
  };
  const window = { parent: { postMessage: (...args) => posted.push(args) } };
  if (!embedded) window.parent = window;
  const document = {
    visibilityState,
    addEventListener: addDocListener,
    removeEventListener: removeDocListener,
    querySelectorAll: (selector) => (selector === "audio, video" ? media : []),
    documentElement: {
      classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) },
      style: {
        setProperty: (name, value) => styles.set(name, value),
        removeProperty: (name) => styles.delete(name),
      },
    },
  };
  const globals = {
    window,
    location: { hash: nonce && "#nonce=" + nonce, pathname: "/s/token/web/index.html", search: "" },
    history: { replaceState: (...args) => (globals.location.hash = new URL(args[2], base).hash) },
    document,
    ...(upload && { fetch: upload }),
  };
  for (const [name, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() =>
      before ? Object.defineProperty(globalThis, name, before) : delete globalThis[name],
    );
  }
  const sdk = await import("../packages/sdk/index.ts?copy=" + ++copies);
  return {
    sdk,
    posted,
    styles,
    classes,
    location: globals.location,
    document,
    docListeners,
    setDocumentVisibility(next) {
      document.visibilityState = next;
      dispatchDoc("visibilitychange", { type: "visibilitychange" }, false);
    },
    dispatchPlay(target) {
      dispatchDoc("play", { type: "play", target }, true);
    },
  };
}

const init = (changes) => ({
  type: "init",
  protocol: 2,
  extensionId: "studio",
  viewId: "studio.main",
  viewInstanceId: "2f1d8a52-6f0b-4f43-9df1-0f4a1c9f2c11",
  project: { id: "default", name: "Demo" },
  available: ["clips", "studio"],
  resourceBase: base,
  storage: { model: "veo" },
  theme: { mode: "dark", variables: { "--background": "#000", "--card": "#111" } },
  ...changes,
});

async function connected(t, { answer, initChanges, ...options } = {}) {
  const env = await page(t, options);
  const connection = env.sdk.connect();
  const [ready, origin, [host]] = env.posted[0];
  t.after(() => host.close());
  const calls = [];
  host.on("message", (call) => {
    calls.push(call);
    const reply = answer?.(call);
    if (reply !== undefined) host.postMessage({ jsonrpc: "2.0", id: call.id, ...reply });
  });
  host.postMessage(init(initChanges));
  const extension = await connection;
  return { ...env, extension, host, calls, ready, origin };
}
const until = async (read) => {
  for (let i = 0; i < 2000; i++) {
    if (read()) return;
    await turn();
  }
  assert.fail("Timed out");
};
const code = (value) => (error) => error.name === "ExtensionError" && error.code === value;

test("the handshake sends the nonce once, removes it and applies the theme", async (t) => {
  const env = await connected(t);
  assert.deepEqual(env.ready, { type: "ready", protocol: 2, nonce: "n-1_A" });
  assert.equal(env.origin, "*");
  assert.equal(env.location.hash, "");
  assert.equal(env.posted.length, 1);
  assert.equal(await env.sdk.connect(), env.extension);
  assert.equal(env.extension.viewInstanceId, init().viewInstanceId);
  assert.ok(env.classes.has("dark"));

  const modes = [];
  env.extension.onTheme((theme) => modes.push(theme.mode));
  const variables = { "--background": "#fff", color: "red" };
  env.host.postMessage({ type: "theme", theme: { mode: "light", variables } });
  await until(() => modes.length);
  assert.deepEqual([...env.styles], [["--background", "#fff"]]);
  assert.ok(!env.classes.has("dark"));
});

test("a page outside T3 Code or without a nonce does not connect", async (t) => {
  const outside = await page(t, { embedded: false });
  await assert.rejects(outside.sdk.connect(), code("NOT_EMBEDDED"));
  const bare = await page(t, { nonce: "" });
  await assert.rejects(bare.sdk.connect(), code("NOT_EMBEDDED"));
  assert.equal(bare.posted.length, 0);
});

test("an unsupported protocol and a silent host reject the connection", async (t) => {
  const old = await page(t);
  const connection = old.sdk.connect();
  old.posted[0][2][0].postMessage(init({ protocol: 3 }));
  await assert.rejects(connection, code("PROTOCOL_MISMATCH"));

  const silent = await page(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const waiting = silent.sdk.connect();
  t.mock.timers.tick(10_000);
  await assert.rejects(waiting, code("HANDSHAKE_TIMEOUT"));
});

test("call maps JSON to rpc and reports host errors with their code", async (t) => {
  const env = await connected(t, {
    answer: ({ params }) =>
      params.route === "save"
        ? { error: { code: -32000, message: "Invalid timeline", data: { code: "CONFLICT" } } }
        : { result: { ok: true } },
  });
  assert.deepEqual(await env.sdk.call(base, "state/view"), { ok: true });
  await env.sdk.call(base, "quote", { model: "veo", start: undefined });
  await assert.rejects(
    env.sdk.call(base, "save", {}),
    (error) => code("CONFLICT")(error) && error.message === "Invalid timeline",
  );
  assert.deepEqual(
    env.calls.map(({ jsonrpc, method, params }) => ({ jsonrpc, method, params })),
    [
      { method: "GET", route: "state/view" },
      { method: "POST", route: "quote", data: { model: "veo" } },
      { method: "POST", route: "save", data: {} },
    ].map((params) => ({ jsonrpc: "2.0", method: "rpc", params })),
  );
  await assert.rejects(
    env.sdk.call("http://127.0.0.1:4000/s/x/resource/", "state"),
    code("WRONG_SCOPE"),
  );
  await assert.rejects(
    env.sdk.call(base, "save", { text: "x".repeat(250_000) }),
    code("REQUEST_TOO_LARGE"),
  );
  assert.equal(env.calls.length, 3);
});

test("files use a one-time upload URL with the declared size and type", async (t) => {
  const requests = [];
  let status = 200;
  const env = await connected(t, {
    answer: () => ({ result: { url: "http://127.0.0.1:4000/s/token/upload/g", expiresAt: 1 } }),
    fetch: async (url, options) => {
      requests.push([url, options]);
      const body = status === 200 ? { key: "k" } : { error: "Too large.", code: "TOO_LARGE" };
      return Response.json(body, { status });
    },
  });
  const image = new File(["1234"], "a.png", { type: "image/png" });
  assert.deepEqual(await env.sdk.call(base, "frame", image), { key: "k" });
  assert.deepEqual(env.calls[0].params, { route: "frame", size: 4, contentType: "image/png" });
  const [url, options] = requests[0];
  assert.equal(url, "http://127.0.0.1:4000/s/token/upload/g");
  assert.equal(options.body, image);
  assert.deepEqual(
    [options.method, options.credentials, options.redirect, options.headers],
    ["POST", "omit", "error", { "Content-Type": "image/png" }],
  );

  status = 413;
  const unknown = new File(["1"], "a.mkv");
  await assert.rejects(env.sdk.call(base, "import/a.mkv", unknown), code("TOO_LARGE"));
  assert.equal(env.calls[1].params.contentType, "application/octet-stream");
});

test("a brief transfers JPEG bytes and enforces its limits", async (t) => {
  const env = await connected(t, { answer: () => ({ result: null }) });
  const jpeg = (bytes) => new File([bytes], "shot.jpg", { type: "image/jpeg" });
  await env.extension.brief("Look", jpeg("abc"));
  const { method, params } = env.calls[0];
  assert.equal(method, "composer.brief");
  assert.ok(params.bytes instanceof ArrayBuffer);
  assert.equal(Buffer.from(params.bytes).toString(), "abc");
  assert.deepEqual([params.text, params.name, params.mime], ["Look", "shot.jpg", "image/jpeg"]);

  const big = jpeg(new Uint8Array(8 * 1024 * 1024 + 1));
  await assert.rejects(env.extension.brief("", big), code("INVALID_IMAGE"));
  await assert.rejects(env.extension.brief("", new File(["a"], "a.png")), code("INVALID_IMAGE"));
  await assert.rejects(env.extension.brief("é".repeat(8193), jpeg("a")), code("TEXT_TOO_LARGE"));
});

test("storage reads at once, coalesces writes and reports failures", async (t) => {
  let broken = false;
  const env = await connected(t, {
    answer: () => (broken ? { error: { code: -32000, message: "Disk full" } } : { result: null }),
  });
  const { storage } = env.extension;
  assert.equal(storage.get("model"), "veo");
  assert.equal(storage.get("width"), null);
  for (let width = 1; width <= 50; width++) storage.set("width", String(width));
  assert.equal(storage.get("width"), "50");
  await until(() => env.calls.at(-1)?.params.value === "50");
  assert.ok(env.calls.length <= 2, "Each step of a drag was saved");

  storage.set("model", null);
  storage.set("model", null);
  await until(() => env.calls.at(-1).params.key === "model");
  assert.equal(env.calls.at(-1).params.value, null);

  broken = true;
  const failures = [];
  storage.onError((error, key) => failures.push([error.message, key]));
  storage.set("width", "60");
  await until(() => failures.length);
  assert.deepEqual(failures, [["Disk full", "width"]]);
  assert.equal(storage.get("width"), "60");

  for (const [key, value] of [
    ["k".repeat(129), "x"],
    ["", "x"],
    ["x", "x".repeat(16 * 1024 + 1)],
  ])
    assert.throws(() => storage.set(key, value), code("STORAGE_LIMIT"));
  assert.throws(() => {
    for (let i = 0; i < 17; i++) storage.set("big" + i, "x".repeat(16 * 1024));
  }, code("STORAGE_LIMIT"));
});

test("calls beyond the host limit wait for a free slot", async (t) => {
  const env = await connected(t);
  const all = Array.from({ length: 40 }, (_, i) => env.sdk.call(base, "state/" + i));
  await until(() => env.calls.length === 32);
  await turn();
  assert.equal(env.calls.length, 32);
  const answered = new Set();
  await until(() => {
    for (const { id, params } of env.calls)
      if (!answered.has(id)) {
        answered.add(id);
        env.host.postMessage({ jsonrpc: "2.0", id, result: params.route });
      }
    return answered.size === 40;
  });
  assert.deepEqual(
    await Promise.all(all),
    Array.from({ length: 40 }, (_, i) => "state/" + i),
  );
});

test("disposal rejects open calls and every later one", async (t) => {
  const env = await connected(t);
  const reasons = [];
  env.extension.onDispose((reason) => reasons.push(reason));
  const open = env.sdk.call(base, "state");
  await until(() => env.calls.length);
  env.host.postMessage({ type: "dispose", reason: "Studio was disabled." });
  await assert.rejects(open, code("VIEW_CLOSED"));
  assert.deepEqual(reasons, ["Studio was disabled."]);
  await assert.rejects(env.sdk.call(base, "state"), /Studio was disabled/);
});

test("resource URLs cannot leave the resource base", async (t) => {
  const { sdk } = await page(t);
  assert.equal(
    sdk.resourceUrl(base, "video/id/" + encodeURIComponent("clip 1.mp4")),
    base + "video/id/clip%201.mp4",
  );
  for (const route of [
    "",
    "/media",
    "media//x",
    "../web/index.html",
    "media/%2e%2e/x",
    "media/a%2Fb",
    "media/a\\b",
    "media/x?y",
    "media/%zz",
  ])
    assert.throws(() => sdk.resourceUrl(base, route), code("INVALID_ROUTE"), route);
});

const fakeMedia = () => {
  const element = {
    paused: false,
    pauses: 0,
    plays: 0,
    play() {
      element.paused = false;
      element.plays++;
    },
    pause() {
      element.paused = true;
      element.pauses++;
    },
  };
  return element;
};

test("visibility defaults to true for legacy hosts, combines host and document state, and pauses media without auto-resume", async (t) => {
  const video = fakeMedia();
  const audio = fakeMedia();
  const env = await connected(t, { media: [video, audio] });
  assert.equal(env.extension.visible, true);
  assert.equal(video.paused, false);
  assert.equal(audio.paused, false);

  const seen = [];
  env.extension.onVisibility((visible) => seen.push(visible));

  // Host hides the frame -> pauses media and emits false.
  env.host.postMessage({ type: "visibility", visible: false });
  await until(() => seen.length === 1);
  assert.equal(env.extension.visible, false);
  assert.deepEqual(seen, [false]);
  assert.equal(video.paused, true);
  assert.equal(audio.paused, true);
  assert.equal(video.pauses, 1);
  assert.equal(audio.pauses, 1);

  // Attempting to play media while hidden is immediately paused by the SDK capture guard.
  const stray = fakeMedia();
  env.dispatchPlay(stray);
  assert.equal(stray.paused, true);
  assert.equal(stray.pauses, 1);

  // Document hiding while host is already hidden does not emit a duplicate transition.
  env.setDocumentVisibility("hidden");
  assert.equal(env.extension.visible, false);
  assert.deepEqual(seen, [false]);

  // Host showing while document is still hidden keeps effective visibility false.
  env.host.postMessage({ type: "visibility", visible: true });
  await turn();
  assert.equal(env.extension.visible, false);
  assert.deepEqual(seen, [false]);

  // Document becoming visible while host is visible emits true, without auto-resuming media.
  env.setDocumentVisibility("visible");
  assert.equal(env.extension.visible, true);
  assert.deepEqual(seen, [false, true]);
  assert.equal(video.paused, true);
  assert.equal(audio.paused, true);
  assert.equal(video.plays, 0);
  assert.equal(audio.plays, 0);

  // Playing media once visible again is allowed.
  const allowed = fakeMedia();
  env.dispatchPlay(allowed);
  assert.equal(allowed.paused, false);
  assert.equal(allowed.pauses, 0);

  // Document hiding while host is visible pauses media and emits false.
  allowed.paused = false;
  video.paused = false;
  env.setDocumentVisibility("hidden");
  assert.equal(env.extension.visible, false);
  assert.deepEqual(seen, [false, true, false]);
  assert.equal(video.paused, true);
});

test("starting hidden in init pauses existing media immediately and disposal detaches DOM listeners", async (t) => {
  const video = fakeMedia();
  const env = await connected(t, { initChanges: { visible: false }, media: [video] });
  assert.equal(env.extension.visible, false);
  assert.equal(video.paused, true);
  assert.equal(video.pauses, 1);

  const seen = [];
  env.extension.onVisibility((visible) => seen.push(visible));
  env.host.postMessage({ type: "dispose", reason: "closed" });
  await until(() => (env.docListeners.get("visibilitychange:false")?.size ?? 0) === 0);
  assert.equal(env.docListeners.get("play:true")?.size ?? 0, 0);

  // Late document events after dispose do nothing.
  env.setDocumentVisibility("hidden");
  env.setDocumentVisibility("visible");
  assert.deepEqual(seen, []);
});

test("Studio playback helpers block play and transport play while hidden without blocking seek", async () => {
  const { resolveTogglePlayback, resolveTransportCommand } = await import(
    "../plugins/studio/web/playback.ts"
  );

  assert.deepEqual(
    resolveTransportCommand(
      { id: "c1", action: "play", revision: "r1" },
      { visible: false, time: 10, total: 10 },
    ),
    { playing: false },
  );
  assert.deepEqual(
    resolveTransportCommand(
      { id: "c2", action: "play", revision: "r1" },
      { visible: true, time: 10, total: 10 },
    ),
    { playing: true, time: 0 },
  );
  assert.deepEqual(
    resolveTransportCommand(
      { id: "c3", action: "play", revision: "r1" },
      { visible: true, time: 2, total: 10 },
    ),
    { playing: true },
  );
  assert.deepEqual(
    resolveTransportCommand(
      { id: "c4", action: "seek", seconds: 3.5, revision: "r1" },
      { visible: false, time: 1, total: 10 },
    ),
    { playing: false, time: 3.5 },
  );
  assert.deepEqual(
    resolveTransportCommand(
      { id: "c5", action: "pause", revision: "r1" },
      { visible: true, time: 1, total: 10 },
    ),
    { playing: false },
  );

  assert.deepEqual(
    resolveTogglePlayback({
      visible: false,
      playing: false,
      hasActiveClip: true,
      time: 0,
      total: 10,
    }),
    { playing: false, seekToZero: false },
  );
  assert.deepEqual(
    resolveTogglePlayback({
      visible: true,
      playing: false,
      hasActiveClip: true,
      time: 10,
      total: 10,
    }),
    { playing: true, seekToZero: true },
  );
  assert.deepEqual(
    resolveTogglePlayback({
      visible: true,
      playing: true,
      hasActiveClip: true,
      time: 4,
      total: 10,
    }),
    { playing: false, seekToZero: false },
  );
});
