// A minimal stand-in for host/web/ExtensionFrame.tsx around the real bridge, API client and theme.
// smoke-electron-main.cjs drives window.smoke and reads window.smoke.log.
import { call, createSession, fetchExtensions, revokeSession, sessionRpc } from "./api.js";
import { createBridgeController } from "./bridge.js";
import { readTheme } from "./theme.js";

const log = { ready: [], rejected: 0, briefs: [], notices: [], errors: [] };
let base;
let project;
let generation = 0;
let view;

async function brief(text, file) {
  const bitmap = await createImageBitmap(file);
  const { name, type, size } = file;
  log.briefs.push({ text, name, type, size, width: bitmap.width, height: bitmap.height });
}

async function close() {
  const current = view;
  view = undefined;
  generation++;
  if (!current) return;
  removeEventListener("message", current.receive);
  current.controller.dispose("unmount");
  current.frame.remove();
  // Like ExtensionFrame, tolerate a session the companion already revoked.
  await revokeSession(base, current.session.sid).catch(() => {});
}

async function open(viewId, nonce) {
  await close();
  const { extensions } = await fetchExtensions(base);
  const extension = extensions.find((item) => item.contributes.views?.some((v) => v.id === viewId));
  const session = await createSession(base, {
    extensionId: extension.id,
    viewId,
    projectId: project.id,
  });
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.referrerPolicy = "no-referrer";
  frame.title = viewId;
  const own = ++generation;
  const controller = createBridgeController({
    protocol: 2,
    baseUrl: base,
    extension,
    viewId,
    project: { id: project.id, name: project.name },
    session,
    generation: own,
    getCurrentGeneration: () => generation,
    getExpectedSource: () => frame.contentWindow,
    getAvailable: () => extensions.filter((item) => item.enabled).map((item) => item.id),
    getTheme: () => readTheme(null),
    sessionRpc: (method, params) =>
      sessionRpc(base, session.sid, method, params).then(
        ({ result }) => result,
        (error) => {
          log.errors.push(`${method} ${params.route ?? ""}: ${error.message}`);
          throw error;
        },
      ),
    onBrief: (text, file) =>
      void brief(text, file).catch((error) => log.errors.push("Brief: " + error.message)),
    onNotify: (level, message) => log.notices.push({ level, message }),
    // Deferred so the bridge can answer before this view is disposed.
    onOpenView: (next) => !!setTimeout(() => void open(next), 50),
    onClose: () => void setTimeout(close, 50),
    onClipboardWrite: async () => {
      throw Error("The smoke test does not touch the clipboard.");
    },
    onTimeout: () => log.errors.push(viewId + " never became ready"),
    onSessionGone: () => log.errors.push(viewId + " session ended"),
  });
  const receive = (event) => {
    if (event.source !== frame.contentWindow) return;
    if (controller.handleWindowMessage(event)) log.ready.push({ viewId, origin: event.origin });
    else log.rejected++;
  };
  view = { viewId, session, frame, controller, receive };
  addEventListener("message", receive);
  frame.src = nonce ? session.entryUrl.replace(/nonce=.*/, "nonce=" + nonce) : session.entryUrl;
  document.body.append(frame);
}

window.smoke = {
  log,
  open,
  close,
  control: (route, data) => call(base, route, data),
  async start(value) {
    project = value;
    ({ url: base } = await call("./", "studio-connect.json"));
  },
  session: () => view && { viewId: view.viewId, ...view.session },
};
