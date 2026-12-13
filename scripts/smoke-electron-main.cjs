// Electron side of scripts/smoke-electron.mjs. Not an entry point of its own.
"use strict";
const { app, BrowserWindow, protocol, session } = require("electron");
const assert = require("node:assert/strict");
const { readFile, writeFile } = require("node:fs/promises");
const { extname, join, resolve, sep } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const config = JSON.parse(process.env.T3_SMOKE_CONFIG);
const secret = config.base.split("/")[3];
const emit = (value) => process.stdout.write("SMOKE " + JSON.stringify(value) + "\n");

// Copied from registerDesktopSchemePrivilegesSync and makeDesktopContentSecurityPolicy in T3
// Nightly 0.1.17-nightly.20261213.6145. Recheck both when T3 changes its protocol handler.
protocol.registerSchemesAsPrivileged([
  {
    scheme: "t3code",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
      codeCache: true,
    },
  },
]);
const HOST_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://challenges.cloudflare.com",
  "connect-src 'self' blob: http: https: ws: wss:",
  "img-src 'self' t3code: blob: data: http: https:",
  "media-src 'self' t3code: blob: http: https:",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self' t3code: data:",
  "worker-src 'self' blob:",
  "frame-src 'self' blob: http: https:",
  "object-src 'self' blob: http: https:",
  "form-action 'self'",
].join("; ");
const MIME = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
};

async function serve(request) {
  const url = new URL(request.url);
  const root = resolve(config.frontend);
  const path = resolve(root, "." + decodeURIComponent(url.pathname));
  if (url.host !== "app" || (path !== root && !path.startsWith(root + sep)))
    return new Response(null, { status: 404 });
  const file = path === root ? join(root, "index.html") : path;
  const body = await readFile(file).catch(() => null);
  if (!body) return new Response(null, { status: 404 });
  return new Response(body, {
    headers: {
      "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
      "Content-Security-Policy": HOST_CSP,
    },
  });
}

const traffic = [];
const problems = [];
const targets = new Map();
const choosers = [];
let win;
let cdp;

// T3 removes Origin and Sec-Fetch-* from main-frame requests and leaves subframes alone.
function installHeaderPolicy() {
  const inSubframe = (details) => {
    try {
      return details.frame != null && details.frame.parent !== null;
    } catch {
      return true;
    }
  };
  const http = { urls: ["http://*/*", "https://*/*"] };
  const { webRequest } = session.defaultSession;
  webRequest.onBeforeSendHeaders(http, (details, callback) => {
    const headers = details.requestHeaders;
    const subframe = inSubframe(details);
    traffic.push({ id: details.id, url: details.url, method: details.method, subframe, headers });
    if (subframe || headers.Origin !== "t3code://app") return callback({});
    callback({
      requestHeaders: Object.fromEntries(
        Object.entries(headers).filter(([name]) => !/^(origin$|sec-fetch-)/i.test(name)),
      ),
    });
  });
  webRequest.onCompleted(http, (details) => {
    const entry = traffic.findLast((item) => item.id === details.id);
    if (entry) entry.status = details.statusCode;
  });
}

async function until(read, label, timeout = 15000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await read();
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    await delay(50);
  }
  throw Error(`Timed out waiting for ${label}. Last value: ${JSON.stringify(last)}`);
}

async function evaluate(expression, target) {
  const { result, exceptionDetails } = await cdp.sendCommand(
    "Runtime.evaluate",
    { expression, awaitPromise: true, returnByValue: true, userGesture: true },
    target,
  );
  if (exceptionDetails)
    throw Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
}
const inHost = (source) => evaluate(source);
const helpers = `
  const named = (name) => [...document.querySelectorAll('button,[role=slider]')].find((item) =>
    (item.getAttribute('aria-label') ?? item.textContent.trim()) === name && item.getClientRects().length);
`;
const inView = (target, source) => evaluate(`(async () => { ${helpers} ${source} })()`, target);

// The sandboxed view runs in its own process, so it is a separate CDP target.
function targetFor(url) {
  const page = url.split("#")[0];
  return [...targets].find(([, target]) => target.url.split("#")[0] === page)?.[0];
}

async function point(target, find, x = 0.5, y = 0.5) {
  const box = await until(
    () =>
      inView(
        target,
        `const item = ${find};
         if (!item || item.matches(':disabled')) return null;
         item.scrollIntoView({ block: 'center' });
         await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
         const { left, top, width, height } = item.getBoundingClientRect();
         return { left, top, width, height };`,
      ),
    find,
  );
  const frame = await inHost(`(() => {
    const { left, top } = document.querySelector('iframe').getBoundingClientRect();
    return { left, top };
  })()`);
  return { x: frame.left + box.left + box.width * x, y: frame.top + box.top + box.height * y };
}
const mouse = (type, { x, y }, buttons) =>
  cdp.sendCommand("Input.dispatchMouseEvent", {
    type,
    x,
    y,
    buttons,
    button: type === "mouseMoved" && !buttons ? "none" : "left",
    clickCount: type === "mouseMoved" ? 0 : 1,
  });
async function click(target, name) {
  const at = await point(target, `named(${JSON.stringify(name)})`);
  await mouse("mouseMoved", at, 0);
  await mouse("mousePressed", at, 1);
  await mouse("mouseReleased", at, 0);
}
async function drag(from, to) {
  await mouse("mouseMoved", from, 0);
  await mouse("mousePressed", from, 1);
  for (let i = 1; i <= 8; i++) {
    const at = { x: from.x + ((to.x - from.x) * i) / 8, y: from.y + ((to.y - from.y) * i) / 8 };
    await mouse("mouseMoved", at, 1);
    await delay(16);
  }
  await mouse("mouseReleased", to, 0);
}
async function setNumber(target, label, value) {
  await inView(
    target,
    `const label = [...document.querySelectorAll('label')].find((item) =>
       item.textContent.trim().startsWith(${JSON.stringify(label)}));
     const input = label.querySelector('input');
     const { set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
     set.call(input, ${JSON.stringify(String(value))});
     input.dispatchEvent(new Event('input', { bubbles: true }));`,
  );
}
// A real click opens the picker. CDP intercepts it, so no dialog appears.
async function chooseFile(target, button, file) {
  const before = choosers.length;
  await click(target, button);
  const chooser = await until(() => choosers[before], `the file picker from "${button}"`);
  assert.equal(chooser.target, target);
  await cdp.sendCommand(
    "DOM.setFileInputFiles",
    { files: [file], backendNodeId: chooser.backendNodeId },
    target,
  );
}

async function openView(viewId) {
  const ready = await inHost("smoke.log.ready.length");
  await inHost(`smoke.open(${JSON.stringify(viewId)})`);
  return attached(viewId, ready);
}
async function attached(viewId, ready) {
  await until(() => inHost(`smoke.log.ready.length > ${ready}`), viewId + " handshake", 10000);
  const current = await inHost("smoke.session()");
  assert.equal(current.viewId, viewId);
  const target = await until(() => targetFor(current.entryUrl), viewId + " frame");
  return { ...current, target };
}
async function status(url, init) {
  const response = await fetch(url, { ...init, headers: { Origin: "null" } });
  await response.arrayBuffer();
  return response.status;
}
async function revoked(current, label) {
  for (const url of [current.entryUrl, current.resourceBase + "media/x/preview.mp4"])
    assert.ok([403, 404].includes(await status(url)), `${label} still serves a scoped URL`);
  return true;
}
const timeline = async () =>
  JSON.parse(await readFile(join(config.project.path, "timeline.json"), "utf8"));
const slider = (target) =>
  inView(
    target,
    `const item = named('Timeline playhead');
     return { now: +item.getAttribute('aria-valuenow'), max: +item.getAttribute('aria-valuemax') };`,
  );

let clips;
let studio;
const steps = [
  [
    "Host page runs at t3code://app with T3's scheme and CSP",
    async () => {
      const page = await inHost(`({
        origin: location.origin,
        secure: isSecureContext,
      })`);
      assert.deepEqual(page, { origin: "t3code://app", secure: true });
      await inHost(`smoke.start(${JSON.stringify(config.project)})`);
    },
  ],
  [
    "Clips loads in an opaque sandbox and completes the handshake",
    async () => {
      clips = await openView("clips.main");
      assert.equal(await inHost("smoke.log.ready.at(-1).origin"), "null");
      assert.equal(await inHost("smoke.log.rejected"), 0);
      await until(() => inView(clips.target, "return !!named('Choose file')"), "the Clips page");
      const page = await inView(
        clips.target,
        `let storage = true, parentPage = true;
         try { localStorage.length } catch { storage = false }
         try { parent.document.title } catch { parentPage = false }
         return { origin: self.origin, storage, parentPage, html: document.documentElement.outerHTML };`,
      );
      assert.deepEqual([page.origin, page.storage, page.parentPage], ["null", false, false]);
      assert.ok(!page.html.includes(secret), "The view contains the control URL");
      assert.ok(!JSON.stringify(clips).includes(secret), "The session contains the control URL");
    },
  ],
  [
    "The bridge rejects a view with the wrong nonce",
    async () => {
      const ready = await inHost("smoke.log.ready.length");
      await inHost('smoke.open("clips.main", "forged")');
      await until(() => inHost("smoke.log.rejected > 0"), "the forged handshake");
      assert.equal(await inHost("smoke.log.ready.length"), ready);
      await until(() => revoked(clips, "The replaced view"), "revocation");
      clips = await openView("clips.main");
    },
  ],
  [
    "Clips uploads a chosen file and cuts it",
    async () => {
      await chooseFile(clips.target, "Choose file", config.media.clips);
      await setNumber(clips.target, "Length (s)", 2);
      await setNumber(clips.target, "Clips", 2);
      await click(clips.target, "Make clips");
      await until(
        () => inView(clips.target, "return document.querySelectorAll('video').length === 2"),
        "two clips",
        45000,
      );
      const upload = traffic.find((item) => item.subframe && item.method === "POST");
      assert.ok(new URL(upload.url).pathname.includes("/upload/"), "Upload skipped its grant");
      assert.equal(upload.status, 200);
      const replay = await status(upload.url, { method: "POST", body: "again" });
      assert.ok(replay >= 400, "An upload grant worked twice");
    },
  ],
  [
    "Clips plays, seeks and reads byte ranges",
    async () => {
      const result = await inView(
        clips.target,
        `const video = document.querySelector('video');
         await video.play();
         for (let i = 0; i < 100 && video.currentTime < 0.2; i++)
           await new Promise((done) => setTimeout(done, 50));
         video.pause();
         const played = video.currentTime;
         const seeked = new Promise((done) => video.addEventListener('seeked', done, { once: true }));
         video.currentTime = 1.5;
         await seeked;
         const response = await fetch(video.src, { headers: { Range: 'bytes=4-19' } });
         return { played, at: video.currentTime, width: video.videoWidth,
           status: response.status, range: response.headers.get('content-range'),
           bytes: (await response.arrayBuffer()).byteLength };`,
      );
      assert.ok(result.played >= 0.2, "Playback did not advance");
      assert.ok(Math.abs(result.at - 1.5) < 0.05, "Seek landed at " + result.at);
      assert.deepEqual([result.width, result.status, result.bytes], [640, 206, 16]);
      assert.match(result.range, /^bytes 4-19\/\d+$/);
    },
  ],
  [
    "Clips hands a clip to Studio and its old session is revoked",
    async () => {
      await click(clips.target, "Add to Studio media");
      const ready = await inHost("smoke.log.ready.length");
      await click(clips.target, "Open Studio");
      studio = await attached("studio.main", ready);
      await until(
        () => inView(studio.target, "return !!named('Append clip-1.mp4')"),
        "the clip in Studio media",
      );
      assert.notEqual(studio.resourceBase, clips.resourceBase);
      await until(() => revoked(clips, "Clips"), "Clips revocation");
    },
  ],
  [
    "Studio imports a chosen file and builds a timeline",
    async () => {
      await chooseFile(studio.target, "Import media", config.media.studio);
      await until(
        async () => (await slider(studio.target)).max > 2.9,
        "the imported clip on the timeline",
        45000,
      );
      await click(studio.target, "Append clip-1.mp4");
      await until(async () => (await slider(studio.target)).max > 4.9, "the appended clip");
      assert.equal((await timeline()).clips.length, 2);
    },
  ],
  [
    "Studio plays its timeline",
    async () => {
      // Appending parks the playhead on the second clip. Home is the editor's jump-to-start key.
      await click(studio.target, "Timeline playhead");
      for (const type of ["keyDown", "keyUp"])
        await cdp.sendCommand("Input.dispatchKeyEvent", {
          type,
          key: "Home",
          code: "Home",
          windowsVirtualKeyCode: 36,
        });
      await until(async () => (await slider(studio.target)).now === 0, "the timeline start");
      await until(
        () => inView(studio.target, "return document.querySelector('video').readyState >= 2"),
        "Studio preview data",
      );
      await click(studio.target, "Play");
      await until(async () => (await slider(studio.target)).now > 0.2, "playback");
      await click(studio.target, "Pause");
      const { now } = await slider(studio.target);
      await delay(250);
      assert.equal((await slider(studio.target)).now, now, "Playback continued after Pause");
    },
  ],
  [
    "Timeline scrubs with pointer capture outside the track",
    async () => {
      const line = "named('Timeline playhead')";
      const from = await point(studio.target, line, 0.2, 0.1);
      const to = await point(studio.target, line, 0.3, 0.1);
      await drag(from, { x: to.x, y: to.y - 250 });
      const { now, max } = await slider(studio.target);
      assert.ok(Math.abs(now / max - 0.3) < 0.02, `The playhead is at ${now} of ${max}`);
      const seconds = await until(
        () =>
          inView(
            studio.target,
            "const video = document.querySelector('video'); return !video.seeking && video.currentTime",
          ),
        "the preview seek",
      );
      assert.ok(Math.abs(seconds - now) < 0.1, `The preview is at ${seconds}, not ${now}`);
    },
  ],
  [
    "Timeline trims a clip and undoes it",
    async () => {
      const before = await timeline();
      const from = await point(studio.target, "document.querySelector('[data-trim=end]')");
      await drag(from, { x: from.x - 120, y: from.y });
      const trimmed = await until(async () => {
        const value = await timeline();
        return value.clips[0].end < before.clips[0].end - 0.1 && value;
      }, "the saved trim");
      assert.equal(trimmed.clips[0].start, before.clips[0].start);
      await click(studio.target, "Undo");
      await until(
        async () => JSON.stringify(await timeline()) === JSON.stringify(before),
        "the saved undo",
      );
    },
  ],
  [
    "Studio sends a JPEG frame and scene text to the composer",
    async () => {
      await click(studio.target, "Add the current shot and preview frame to your draft");
      const brief = await until(() => inHost("smoke.log.briefs[0]"), "the composer brief", 20000);
      assert.match(brief.text, /^Studio shot 1 of 2 at /);
      assert.equal(brief.type, "image/jpeg");
      assert.ok(brief.width > 0 && brief.height > 0 && brief.size <= 8 * 1024 * 1024);
      assert.ok(!brief.text.includes(secret), "The brief contains the control URL");
    },
  ],
  [
    "Scoped traffic had no failures and never carried the control URL",
    async () => {
      const scoped = traffic.filter((item) => item.subframe);
      const served = (name, code) =>
        scoped.some((item) => item.url.endsWith(name) && item.status === code);
      assert.ok(served("/wave", 200), "No waveform loaded");
      assert.ok(served("/strip.jpg", 200), "No filmstrip loaded");
      assert.ok(served("/preview.mp4", 206), "No ranged preview loaded");
      for (const item of scoped) {
        assert.ok(!(item.status >= 400), `${item.status} ${item.method} ${item.url}`);
        assert.ok(
          !JSON.stringify([item.url, item.headers]).includes(secret),
          "A view request carried the control URL",
        );
      }
      assert.deepEqual(problems, []);
      assert.deepEqual(await inHost("smoke.log.errors"), []);
    },
  ],
  [
    "Studio CSP blocks requests outside its session",
    async () => {
      const outside = [new URL(config.base).origin + "/health", "https://example.invalid/"];
      const before = traffic.length;
      const blocked = await inView(
        studio.target,
        `const seen = [];
         addEventListener('securitypolicyviolation', (event) => seen.push(event.effectiveDirective));
         for (const url of ${JSON.stringify(outside)}) await fetch(url).catch(() => {});
         await new Promise((done) => setTimeout(done, 100));
         return seen;`,
      );
      assert.deepEqual(blocked, ["connect-src", "connect-src"]);
      assert.ok(!traffic.slice(before).some((item) => outside.includes(item.url)));
      // Those violations were the point. Keep them out of a later failure report.
      problems.length = 0;
    },
  ],
  [
    "Disabling Studio revokes its open view and leaves Clips working",
    async () => {
      await inHost(`smoke.control("extensions/studio/disable", {})`);
      await revoked(studio, "Studio");
      const call = { method: "rpc", params: { method: "GET", route: "state" } };
      await assert.rejects(
        inHost(`smoke.control("sessions/${studio.sid}/rpc", ${JSON.stringify(call)})`),
      );
      const { extensions } = await inHost(`smoke.control("extensions")`);
      assert.equal(extensions.find((item) => item.id === "studio").enabled, false);
      const again = await openView("clips.main");
      await until(
        () => inView(again.target, "return document.querySelectorAll('video').length === 2"),
        "saved clips",
      );
      await inHost("smoke.close()");
      await revoked(again, "Closed Clips");
    },
  ],
];

function onDebuggerMessage(_event, method, params, parent) {
  if (method === "Target.attachedToTarget" && params.targetInfo.type === "iframe") {
    const { url, targetId } = params.targetInfo;
    targets.set(params.sessionId, { url, targetId });
    void cdp
      .sendCommand("Page.enable", {}, params.sessionId)
      .then(() =>
        cdp.sendCommand("Page.setInterceptFileChooserDialog", { enabled: true }, params.sessionId),
      )
      .catch(() => {});
  }
  if (method === "Target.targetInfoChanged")
    for (const target of targets.values())
      if (target.targetId === params.targetInfo.targetId) target.url = params.targetInfo.url;
  if (method === "Target.detachedFromTarget") targets.delete(params.sessionId);
  if (method === "Page.fileChooserOpened")
    choosers.push({ target: parent, backendNodeId: params.backendNodeId });
}

async function launch() {
  protocol.handle("t3code", serve);
  installHeaderPolicy();
  // Never shown. T3 also disables background throttling for its main window.
  win = new BrowserWindow({
    width: 1280,
    height: 860,
    show: false,
    useContentSize: true,
    webPreferences: {
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("console-message", ({ level, message }) => {
    if (/Content Security Policy|Uncaught/i.test(message)) problems.push(`${level}: ${message}`);
  });
  cdp = win.webContents.debugger;
  cdp.attach("1.3");
  cdp.on("message", onDebuggerMessage);
  await cdp.sendCommand("Target.setDiscoverTargets", { discover: true });
  await cdp.sendCommand("Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: false,
    flatten: true,
  });
  await win.loadURL("t3code://app/");
}

async function main() {
  app.setPath("userData", join(config.work, "profile"));
  if (process.platform === "darwin") app.setActivationPolicy("prohibited");
  await app.whenReady();
  const { electron } = process.versions;
  const matches = config.nightly?.split(".")[0] === electron.split(".")[0];
  emit({
    status: matches ? "pass" : "gap",
    name: `Electron ${electron} matches the installed Nightly major`,
    detail: matches ? undefined : `Nightly uses ${config.nightly ?? "an unknown version"}.`,
  });
  let failed = false;
  for (const [name, run] of [["Electron opens the host page", launch], ...steps]) {
    if (failed) {
      emit({ status: "skip", name, detail: "An earlier step failed." });
      continue;
    }
    try {
      await run();
      emit({ status: "pass", name });
    } catch (error) {
      failed = true;
      const log = await Promise.resolve(inHost("smoke.log")).catch(() => null);
      emit({
        status: "fail",
        name,
        detail: [error.message, ...problems, log && "Host log: " + JSON.stringify(log)]
          .filter(Boolean)
          .join("\n      ")
          .replaceAll(secret, "<control>"),
      });
      const image = await win?.webContents.capturePage().catch(() => null);
      if (image) await writeFile(join(config.work, "failure.png"), image.toPNG());
    }
  }
  emit({ done: true });
  app.exit(failed ? 1 : 0);
}
void main();
