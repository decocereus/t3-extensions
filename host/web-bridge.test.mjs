import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { readFileSync, readdirSync } from "node:fs";

// These modules import only types, so Node runs them without a bundler or a T3 checkout.
const api = await import("./web/api.ts");
const bridge = await import("./web/bridge.ts");
const state = await import("./web/state.ts");
const { readTheme } = await import("./web/theme.ts");

const SECRET = "a".repeat(64);
const BASE_URL = `http://127.0.0.1:43210/${SECRET}/`;
const SCOPED = "http://127.0.0.1:43210/s/token/";
const FRAME = { name: "mounted frame" };

const studio = (changes = {}) => ({
  id: "studio",
  aliases: ["decocereus.studio"],
  name: "Studio",
  version: "1.1.0",
  digest: "b".repeat(64),
  provenance: "builtin",
  source: "builtin",
  trust: "native",
  enabled: true,
  status: "active",
  nativeApproved: true,
  mcpApproved: false,
  permissions: ["project.read"],
  contributes: {
    views: [{ id: "studio.main", title: "Studio", order: 10 }],
    commands: [{ id: "studio.open", title: "Open Studio", view: "studio.main" }],
  },
  pendingJobs: 0,
  ...changes,
});
const clips = (changes = {}) =>
  studio({
    id: "clips",
    aliases: ["decocereus.clips"],
    name: "Clips",
    digest: "c".repeat(64),
    contributes: {
      views: [{ id: "clips.main", title: "Clips", order: 20 }],
      commands: [{ id: "clips.open", title: "Open Clips", view: "clips.main" }],
    },
    ...changes,
  });

const session = (changes = {}) => ({
  sid: "11111111-2222-4333-8444-555555555555",
  entryUrl: SCOPED + "web/index.html#nonce=once",
  resourceBase: SCOPED + "resource/",
  nonce: "once",
  expiresAt: 0,
  storage: { mediaWidth: "240" },
  ...changes,
});
const ready = (port, changes = {}) => ({
  source: FRAME,
  origin: "null",
  data: { type: "ready", protocol: 2, nonce: "once" },
  ports: [port],
  ...changes,
});

// Mounts a controller. `open` completes the handshake and returns the view's end of the port.
function mount(t, options = {}) {
  const seen = { rpc: [], views: [], notices: [], briefs: [], gone: 0, closed: 0 };
  const controller = bridge.createBridgeController({
    protocol: 2,
    baseUrl: BASE_URL,
    extension: studio(),
    viewId: "studio.main",
    project: { id: "p", name: "Launch", path: "/private/launch" },
    session: session(),
    getExpectedSource: () => FRAME,
    getAvailable: () => ["studio", "clips"],
    getTheme: () => ({ mode: "dark", variables: { "--background": "#000" } }),
    sessionRpc: async (method, params) => {
      seen.rpc.push({ method, params });
      return { ok: true };
    },
    onBrief: (text, file) => seen.briefs.push({ text, file }),
    onNotify: (level, text) => seen.notices.push({ level, text }),
    onOpenView: (view) => {
      seen.views.push(view);
      return view !== "missing.main";
    },
    onClose: () => seen.closed++,
    onClipboardWrite: async () => {},
    onSessionGone: () => seen.gone++,
    ...options,
  });
  t.after(() => controller.dispose("done"));
  async function open() {
    const { port1, port2 } = new MessageChannel();
    t.after(() => port1.close());
    const messages = [];
    const waiting = [];
    port1.onmessage = ({ data }) => {
      const index = waiting.findIndex((item) => item.matches(data));
      if (index < 0) messages.push(data);
      else waiting.splice(index, 1)[0].resolve(data);
    };
    const next = (matches) => {
      const index = messages.findIndex(matches);
      if (index >= 0) return Promise.resolve(messages.splice(index, 1)[0]);
      return new Promise((resolve) => waiting.push({ matches, resolve }));
    };
    assert.equal(controller.handleWindowMessage(ready(port2)), true);
    const init = await next((data) => data.type === "init");
    let id = 0;
    async function call(method, params = {}, transfer = []) {
      const own = ++id;
      port1.postMessage({ jsonrpc: "2.0", id: own, method, params }, transfer);
      const reply = await next((data) => data.id === own);
      return reply.error ? { code: reply.error.data.code, text: reply.error.message } : reply;
    }
    return { init, call, next };
  }
  return { controller, seen, open };
}

test("Views and commands come only from enabled extensions, in a stable order", () => {
  const list = [clips(), studio(), clips({ id: "off", enabled: false })];
  const views = state.collectViews(list);
  assert.deepEqual(
    views.map(({ view }) => view.id),
    ["studio.main", "clips.main"],
  );
  assert.deepEqual(
    state.collectCommands(list).map(({ command }) => command.id),
    ["clips.open", "studio.open"],
  );
  for (const target of ["clips.main", "clips", "decocereus.clips"])
    assert.equal(state.resolveView(views, target).view.id, "clips.main");
  assert.equal(state.resolveView(views, "gone.main"), undefined);
});

test("A web-only tool enabled from an empty manager can open at once", () => {
  const notes = studio({
    id: "notes",
    trust: "web",
    nativeApproved: false,
    contributes: { views: [{ id: "notes.main", title: "Notes" }] },
  });
  assert.deepEqual(state.collectViews([{ ...notes, enabled: false, status: "disabled" }]), []);
  assert.equal(state.resolveView(state.collectViews([notes]), "notes").view.id, "notes.main");
});

test("Polls keep an unchanged snapshot and ignore an answer older than the last change", () => {
  const current = { revision: 4, extensions: [studio()] };
  assert.equal(state.advance(current, structuredClone(current)), current);
  assert.equal(state.advance(current, { revision: 3, extensions: [] }), current);
  const next = { revision: 4, extensions: [studio({ status: "failed" })] };
  assert.equal(state.advance(current, next), next);
});

test("An external reload changes the session stamp even when the version stays the same", () => {
  const before = state.sessionStamp(4, studio());
  assert.equal(state.sessionStamp(4, studio({ pendingJobs: 2 })), before);
  assert.notEqual(state.sessionStamp(5, studio()), before);
  assert.notEqual(state.sessionStamp(4, studio({ status: "failed" })), before);
  assert.notEqual(state.sessionStamp(4, studio({ digest: "d".repeat(64) })), before);
});

test("A waiting version is reviewed by digest beside the one in use", () => {
  const candidate = {
    name: "Clips",
    version: "1.1.0",
    digest: "d".repeat(64),
    provenance: "unsigned",
    trust: "native",
    permissions: ["project.read", "network"],
    contributes: { mcp: { id: "clips", title: "Clips", tools: "server/tools.json" } },
  };
  const active = clips({ trust: "web", candidate });
  const review = state.findReview([active], { id: "clips", digest: candidate.digest });
  assert.equal(review.release, candidate);
  assert.equal(review.current, active);
  assert.equal(state.collectViews([active]).length, 1);
  assert.deepEqual(state.addedCapabilities(candidate, active), {
    permissions: ["network"],
    native: true,
    mcp: true,
  });

  // A replaced candidate, or a version already running, has nothing left to approve.
  assert.equal(state.findReview([active], { id: "clips", digest: "e".repeat(64) }), undefined);
  assert.equal(state.findReview([active], active), undefined);
  const disabled = clips({ enabled: false });
  assert.equal(state.findReview([disabled], disabled).release, disabled);
  assert.equal(state.findReview([disabled], disabled).current, undefined);
});

test("Version order decides between an update and a rollback", () => {
  const ordered = [
    "1.0.0-alpha",
    "1.0.0-alpha.1",
    "1.0.0-beta.2",
    "1.0.0-beta.11",
    "1.0.0",
    "1.10.0",
  ];
  for (const [index, version] of ordered.slice(1).entries()) {
    assert.ok(state.isNewer(version, ordered[index]), version);
    assert.ok(!state.isNewer(ordered[index], version), version);
  }
  assert.ok(!state.isNewer("1.0.0+b", "1.0.0+a"));
  const catalog = ["0.9.0", "1.2.0", "1.1.0"].map((version) => ({ id: "clips", version }));
  assert.equal(state.findCatalogUpdate(clips(), catalog).version, "1.2.0");
  const waiting = clips({ candidate: { version: "1.2.0" } });
  assert.equal(state.findCatalogUpdate(waiting, catalog), undefined);
  assert.equal(state.inferInstallSource(" /tmp/CLIPS.T3EXT "), "package");
  assert.equal(state.inferInstallSource("/tmp/clips"), "directory");
  assert.ok(state.matchesSearch(" cli main ", ["Clips", "clips.main"]));
  assert.ok(!state.matchesSearch("studio", ["Clips"]));
});

test("Only approved Studio gets fullscreen and autoplay, and every frame stays sandboxed", () => {
  assert.equal(state.frameFeatures(studio()), "fullscreen; autoplay");
  for (const other of [studio({ enabled: false }), studio({ nativeApproved: false }), clips()])
    assert.equal(state.frameFeatures(other), undefined);
  const source = readFileSync(new URL("./web/ExtensionFrame.tsx", import.meta.url), "utf8");
  assert.match(source, /sandbox="allow-scripts"\n/);
  assert.doesNotMatch(source, /allow-same-origin/);
});

test("Pure host modules stay free of runtime imports, and the host folder has no tests", () => {
  const folder = new URL("./web/", import.meta.url);
  for (const name of ["api", "bridge", "state", "theme"])
    assert.doesNotMatch(
      readFileSync(new URL(name + ".ts", folder), "utf8"),
      /^import (?!type )|^export .* from /m,
    );
  // Every file in this folder is part of the host build digest.
  assert.deepEqual(
    readdirSync(folder).filter((name) => name.includes(".test.")),
    [],
  );
});

test("The theme passes on allowlisted variables only", () => {
  const values = { "--background": "#111", "--secret-token": "hidden" };
  const root = { classList: { contains: (name) => name === "dark" }, getAttribute: () => null };
  const style = { getPropertyValue: (name) => values[name] ?? "" };
  assert.deepEqual(readTheme(null, { documentElement: root }, { getComputedStyle: () => style }), {
    mode: "dark",
    variables: { "--background": "#111" },
  });
});

test("The companion client sends digest-bound approvals and keeps structured errors", async (t) => {
  const seen = [];
  const server = createServer(async (req, res) => {
    const body = Buffer.concat(await req.toArray()).toString();
    seen.push([req.method, req.url, body ? JSON.parse(body) : null]);
    if (req.url.startsWith("/sessions/")) return res.writeHead(204).end();
    if (req.url.endsWith("/disable"))
      return res.writeHead(409).end(JSON.stringify({ error: "Busy.", code: "EXTENSION_BUSY" }));
    if (req.url === "/catalog") return res.writeHead(502).end("<html>");
    res.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const base = `http://127.0.0.1:${server.address().port}/`;
  await api.enableExtension(base, "clips", { digest: "d", allowNative: true });
  await api.interruptExtension(base, "clips", "reload", true);
  await api.interruptExtension(base, "clips", "uninstall", false);
  await api.interruptExtension(base, "clips", "uninstall", true);
  assert.equal(await api.revokeSession(base, "a/b"), undefined);
  assert.deepEqual(seen, [
    ["POST", "/extensions/clips/enable", { digest: "d", allowNative: true }],
    ["POST", "/extensions/clips/reload", { drain: true }],
    ["DELETE", "/extensions/clips", null],
    ["DELETE", "/extensions/clips?drain=1", null],
    ["DELETE", "/sessions/a%2Fb", null],
  ]);
  await assert.rejects(api.interruptExtension(base, "clips", "disable", false), (error) => {
    assert.ok(api.isApiError(error));
    assert.deepEqual([error.status, error.code, error.message], [409, "EXTENSION_BUSY", "Busy."]);
    return true;
  });
  await assert.rejects(api.fetchCatalog(base), { status: 502, code: "REQUEST_FAILED" });
});

test("The handshake accepts one matching message from the mounted frame", async (t) => {
  const { controller, open } = mount(t);
  const attempts = [
    { source: { name: "other" } },
    { origin: "http://127.0.0.1:43210" },
    { data: { type: "ready", protocol: 2, nonce: "wrong" } },
    { data: { type: "ready", protocol: 1, nonce: "once" } },
    { data: null },
    { ports: [] },
  ];
  const offer = (changes) => {
    const { port1, port2 } = new MessageChannel();
    const accepted = controller.handleWindowMessage(ready(port2, changes));
    port1.close();
    return accepted;
  };
  for (const changes of attempts) assert.equal(offer(changes), false);
  const extra = [new MessageChannel(), new MessageChannel()];
  assert.equal(offer({ ports: extra.map(({ port2 }) => port2) }), false);
  for (const { port1 } of extra) port1.close();

  const { init, next } = await open();
  assert.deepEqual(init, {
    type: "init",
    protocol: 2,
    extensionId: "studio",
    viewId: "studio.main",
    viewInstanceId: session().sid,
    project: { id: "p", name: "Launch" },
    available: ["studio", "clips"],
    resourceBase: SCOPED + "resource/",
    storage: { mediaWidth: "240" },
    theme: { mode: "dark", variables: { "--background": "#000" } },
    visible: true,
  });
  assert.equal(offer({}), false);

  controller.sendTheme({ mode: "light", variables: {} });
  controller.sendVisibility(true);
  controller.sendVisibility(false);
  controller.sendVisibility(false);
  controller.sendVisibility(true);
  controller.sendEvent("leak", { url: BASE_URL });
  controller.sendEvent("extensions.changed", { available: ["studio"] });
  assert.equal((await next(() => true)).type, "theme");
  assert.deepEqual(await next(() => true), { type: "visibility", visible: false });
  assert.deepEqual(await next(() => true), { type: "visibility", visible: true });
  assert.equal((await next(() => true)).name, "extensions.changed");
  controller.dispose("unmount");
  assert.deepEqual(await next(() => true), { type: "dispose", reason: "unmount" });
});

test("Visibility handles initial hidden state, late handshakes, and stale ports", async (t) => {
  // Initial hidden state from getVisible.
  let hiddenVisible = false;
  const hidden = mount(t, { getVisible: () => hiddenVisible });
  const hiddenView = await hidden.open();
  assert.equal(hiddenView.init.visible, false);
  hidden.controller.sendVisibility(false);
  hidden.controller.sendVisibility(true);
  assert.deepEqual(await hiddenView.next(() => true), { type: "visibility", visible: true });

  // Visibility changes arriving before a late handshake are folded into init without losing updates.
  const late = mount(t, { getVisible: () => true });
  late.controller.sendVisibility(false);
  late.controller.sendVisibility(true);
  late.controller.sendVisibility(false);
  // A stale handshake with the wrong nonce is refused and does not consume pending visibility.
  const stray = new MessageChannel();
  assert.equal(
    late.controller.handleWindowMessage(
      ready(stray.port2, { data: { type: "ready", protocol: 2, nonce: "stale" } }),
    ),
    false,
  );
  stray.port1.close();

  const lateView = await late.open();
  assert.equal(lateView.init.visible, false);
  // Duplicate false is suppressed; transitioning to true posts once.
  late.controller.sendVisibility(false);
  late.controller.sendVisibility(true);
  assert.deepEqual(await lateView.next(() => true), { type: "visibility", visible: true });
  late.controller.dispose("unmount");
  assert.deepEqual(await lateView.next(() => true), { type: "dispose", reason: "unmount" });
  // Post-dispose visibility updates are ignored.
  late.controller.sendVisibility(false);
});

test("A view that starts too late is refused", async (t) => {
  const expired = Promise.withResolvers();
  const { controller } = mount(t, { readyTimeoutMs: 1, onTimeout: expired.resolve });
  await expired.promise;
  const { port1, port2 } = new MessageChannel();
  assert.equal(controller.handleWindowMessage(ready(port2)), false);
  port1.close();
});

test("Session URLs never carry the control secret", (t) => {
  for (const changes of [
    { entryUrl: BASE_URL + "web/index.html" },
    { resourceBase: SCOPED + SECRET + "/" },
    { resourceBase: "https://example.com/s/token/" },
  ])
    assert.throws(() => mount(t, { session: session(changes) }), { code: "INVALID_SCOPED_URL" });
});

test("Calls need their declared permission", async (t) => {
  const { open, seen } = mount(t, { extension: studio({ permissions: [] }) });
  const { call } = await open();
  for (const [method, params] of [
    ["rpc", { method: "GET", route: "state" }],
    ["rpc", { method: "POST", route: "state" }],
    ["composer.brief", {}],
    ["ui.notify", { level: "info", message: "Hi" }],
    ["ui.openView", { viewId: "clips.main" }],
    ["commands.execute", { command: "clips.open" }],
    ["storage.get", { key: "k" }],
    ["storage.set", { key: "k", value: null }],
    ["resource.url", { route: "media/a/preview.mp4" }],
    ["resource.uploadUrl", { route: "frame", size: 1, contentType: "image/png" }],
    ["clipboard.write", { text: "x" }],
  ])
    assert.equal((await call(method, params)).code, "PERMISSION_DENIED", method);
  assert.equal((await call("toString")).code, "METHOD_NOT_FOUND");
  assert.deepEqual(seen.rpc, []);
});

test("RPC is limited to native workers and safe relative routes", async (t) => {
  const permissions = ["project.read", "project.write"];
  const { open, seen } = mount(t, { extension: studio({ permissions }) });
  const { call } = await open();
  const rpc = (route, extra = {}) => call("rpc", { method: "GET", route, ...extra });
  for (const route of ["/state", "../state", "a//b", "%2e%2e/x", "a%2Fb", "a\\b", "%", ""])
    assert.equal((await rpc(route)).code, "INVALID_PARAMS", route);
  assert.equal((await rpc("%61gent")).code, "PERMISSION_DENIED");
  assert.equal((await rpc("state", { data: [] })).code, "INVALID_PARAMS");
  assert.deepEqual((await rpc("state", { method: "POST", data: { a: 1 } })).result, { ok: true });
  assert.deepEqual(seen.rpc, [
    { method: "rpc", params: { method: "POST", route: "state", data: { a: 1 } } },
  ]);

  const web = await mount(t, { extension: studio({ trust: "web", permissions }) }).open();
  assert.equal(
    (await web.call("rpc", { method: "GET", route: "state" })).code,
    "PERMISSION_DENIED",
  );
});

test("A command with a view opens that view, and other commands run in the worker", async (t) => {
  const views = { "studio.open": "studio.main", "clips.open": "clips.main" };
  const { open, seen } = mount(t, {
    extension: studio({
      permissions: ["commands.execute:clips.open", "commands.execute:clips.cut"],
    }),
    getCommandView: (command) => views[command],
  });
  const { call } = await open();
  const run = (command, args) => call("commands.execute", { command, ...(args && { args }) });
  assert.deepEqual((await run("studio.open")).result, { view: "studio.main" });
  assert.deepEqual((await run("clips.open")).result, { view: "clips.main" });
  assert.deepEqual(seen.views, ["studio.main", "clips.main"]);
  assert.deepEqual(seen.rpc, []);
  await run("clips.cut", { from: 1 });
  assert.deepEqual(seen.rpc, [
    { method: "commands.execute", params: { command: "clips.cut", args: { from: 1 } } },
  ]);
  assert.equal((await run("notes.open")).code, "PERMISSION_DENIED");
});

test("Interface calls reach the host callbacks with checked values", async (t) => {
  const copied = [];
  const { open, seen } = mount(t, {
    extension: studio({
      permissions: ["composer.brief", "clipboard.write", "ui.notify", "ui.openView", "storage"],
    }),
    onClipboardWrite: async (text) => {
      if (text === "no") throw bridge.bridgeError("CLIPBOARD_DENIED", "The copy was cancelled.");
      copied.push(text);
    },
  });
  const { call } = await open();
  const brief = (changes) => {
    const bytes = new Uint8Array([0xff, 0xd8]).buffer;
    const params = { text: "Shot 1", name: "a.jpg", mime: "image/jpeg", bytes, ...changes };
    return call("composer.brief", params, [bytes]);
  };
  assert.equal((await brief()).result, null);
  const [{ text, file }] = seen.briefs;
  assert.deepEqual([text, file.name, file.type, file.size], ["Shot 1", "a.jpg", "image/jpeg", 2]);
  for (const changes of [
    { mime: "image/png" },
    { name: "../a.jpg" },
    { text: "x".repeat(16 * 1024 + 1) },
    { bytes: new ArrayBuffer(0) },
  ])
    assert.equal((await brief(changes)).code, "INVALID_PARAMS");

  assert.equal((await call("clipboard.write", { text: "yes" })).result, null);
  assert.equal((await call("clipboard.write", { text: "no" })).code, "CLIPBOARD_DENIED");
  assert.deepEqual(copied, ["yes"]);
  await call("ui.notify", { level: "success", message: " Saved " });
  assert.deepEqual(seen.notices, [{ level: "success", text: "Saved" }]);
  assert.equal((await call("ui.notify", { level: "loud", message: "x" })).code, "INVALID_PARAMS");
  assert.equal((await call("ui.openView", { viewId: "missing.main" })).code, "VIEW_NOT_FOUND");
  assert.equal((await call("ui.close")).result, null);
  assert.equal(seen.closed, 1);
  for (const params of [
    { key: "k".repeat(129), value: "x" },
    { key: "k", value: "v".repeat(16 * 1024 + 1) },
    { key: "k" },
  ])
    assert.equal((await call("storage.set", params)).code, "INVALID_PARAMS");
  assert.equal(
    (await call("clipboard.write", { text: "a".repeat(260_000) })).code,
    "REQUEST_TOO_LARGE",
  );
});

test("Replies and errors cannot leak the control secret", async (t) => {
  const replies = {
    error: () => {
      throw Error(`Could not reach ${BASE_URL}projects`);
    },
    body: () => ({ url: BASE_URL }),
    large: () => "x".repeat(bridge.MAX_REPLY_BYTES),
    "resource.url": () => BASE_URL + "media",
    "resource.uploadUrl": () => ({ url: SCOPED + "upload/grant", expiresAt: 1 }),
  };
  const { open } = mount(t, {
    extension: studio({ permissions: ["project.read", "resource.read", "resource.upload"] }),
    sessionRpc: async (method, { route }) => replies[method === "rpc" ? route : method](),
  });
  const { call } = await open();
  const rpc = (route) => call("rpc", { method: "GET", route });
  assert.equal((await rpc("error")).text.includes(SECRET), false);
  assert.equal((await rpc("body")).code, "SECRET_EXPOSURE");
  assert.equal((await rpc("large")).code, "RESPONSE_TOO_LARGE");
  assert.equal((await call("resource.url", { route: "media" })).code, "INVALID_SCOPED_URL");
  const upload = { route: "frame", size: 1, contentType: "image/png" };
  assert.equal((await call("resource.uploadUrl", upload)).result.url, SCOPED + "upload/grant");
  assert.equal((await call("resource.uploadUrl", { ...upload, size: 0 })).code, "INVALID_PARAMS");
});

test("Only a closed session asks the host to reconnect", async (t) => {
  let code = "NOT_FOUND";
  const { open, seen } = mount(t, {
    sessionRpc: async () => {
      throw Object.assign(Error("Gone."), { status: 404, code });
    },
  });
  const { call } = await open();
  // A missing clip or command also answers 404. Reconnecting then would discard the view's work.
  assert.equal((await call("rpc", { method: "GET", route: "state" })).code, "NOT_FOUND");
  assert.equal(seen.gone, 0);
  code = "SESSION_NOT_FOUND";
  assert.equal((await call("rpc", { method: "GET", route: "state" })).code, code);
  assert.equal(seen.gone, 1);
});

test("A view can have 32 calls in flight", async (t) => {
  const release = Promise.withResolvers();
  const { open } = mount(t, { sessionRpc: () => release.promise });
  const { call } = await open();
  const rpc = () => call("rpc", { method: "GET", route: "state" });
  const pending = Array.from({ length: 32 }, rpc);
  assert.equal((await rpc()).code, "TOO_MANY_REQUESTS");
  release.resolve("done");
  assert.ok((await Promise.all(pending)).every(({ result }) => result === "done"));
  assert.equal((await rpc()).result, "done");
});
