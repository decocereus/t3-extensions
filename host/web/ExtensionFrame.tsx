import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useGT } from "gt-react";
import { AlertCircle, Blocks, Clipboard, LoaderCircle, RefreshCw } from "lucide-react";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { createSession, isApiError, message, renewSession, revokeSession, sessionRpc } from "./api";
import { bridgeError, createBridgeController, isSessionGone, type Bridge } from "./bridge";
import { Dialog } from "./Dialog";
import { frameFeatures } from "./state";
import { observeTheme, readTheme } from "./theme";
import type { ContributedView, ExtensionSummary, Project, SessionDescriptor } from "./types";
import styles from "./host.module.css";

const RENEW_INTERVAL_MS = 3 * 60 * 1000;

type Props = {
  base: string;
  protocol: number;
  extension: ExtensionSummary;
  view: ContributedView;
  project: Project;
  /** IDs of the enabled extensions. */
  available: string[];
  /** Whether this view is visible in the host layout. Defaults to `true`. */
  visible?: boolean | undefined;
  /** Changes whenever the companion may have ended this view's session. */
  stamp: string;
  /** Reads the companion's current state, which updates `stamp`. */
  refresh: () => void;
  brief: (text: string, frame: File) => void;
  openView: (viewId: string) => boolean;
  commandView: (command: string) => string | undefined;
  close: () => void;
};

/** Shows one view. Its parent keys it by project and view, so those never change while mounted. */
export function ExtensionFrame({ openManager, ...props }: Props & { openManager: () => void }) {
  const gt = useGT();
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<{ stamp: string; text: string }>();
  const reconnect = () => {
    setFailure(undefined);
    setAttempt(attempt + 1);
  };

  // A failure holds until the extension changes. An external reload then opens a new session.
  if (failure?.stamp === props.stamp)
    return (
      <div className={styles["st-empty"]} role="alert">
        <AlertCircle />
        <strong>{props.view.title}</strong>
        <small className={styles.errorDetail}>{failure.text}</small>
        <div className={styles["st-row"]}>
          <Button size="sm" onClick={reconnect}>
            <RefreshCw />
            {gt`Retry`}
          </Button>
          <Button size="sm" variant="outline" onClick={openManager}>
            <Blocks />
            {gt`Manage extensions`}
          </Button>
        </div>
      </div>
    );
  return (
    <SessionFrame
      key={attempt}
      {...props}
      ready={() => setFailure(undefined)}
      reconnect={reconnect}
      fail={(text) => {
        setFailure({ stamp: props.stamp, text });
        // A crashed worker restarts within seconds. Seeing it fail now means seeing it return.
        props.refresh();
      }}
    />
  );
}

/** A view is visible only while both the host layout and the window show it. */
const isShown = (visible: boolean) => visible && document.visibilityState !== "hidden";

type Copy = { id: number; text: string; resolve: () => void; reject: (error: Error) => void };

function SessionFrame(
  props: Props & { ready: () => void; reconnect: () => void; fail: (text: string) => void },
) {
  const gt = useGT();
  const { base, extension, view, stamp } = props;
  const container = useRef<HTMLDivElement>(null);
  const iframe = useRef<HTMLIFrameElement>(null);
  const bridge = useRef<Bridge>(null);
  const [session, setSession] = useState<SessionDescriptor & { stamp: string }>();
  const [ready, setReady] = useState(false);
  const [copies, setCopies] = useState<Copy[]>([]);
  const visible = props.visible ?? true;
  const latest = useEffectEvent(() => props);
  const readVisible = useEffectEvent(() => isShown(visible));
  const renew = useEffectEvent(async (sid: string) => {
    try {
      await renewSession(base, sid);
    } catch (error) {
      if (isSessionGone(error)) props.reconnect();
    }
  });
  const timedOut = useEffectEvent(() => props.fail(gt`This view did not start within 10 seconds.`));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Holds the companion session and the sandboxed frame's message port until unmount.
  useEffect(() => {
    let live = true;
    let release = () => {};
    async function connect() {
      const { base, protocol, extension, view, project } = latest();
      const created = await createSession(base, {
        protocol,
        extensionId: extension.id,
        viewId: view.id,
        projectId: project.id,
      });
      const revoke = () => void revokeSession(base, created.sid).catch(() => {});
      if (!live) return revoke();
      release = revoke;
      const controller = createBridgeController({
        protocol,
        baseUrl: base,
        extension,
        viewId: view.id,
        project,
        session: created,
        getExpectedSource: () => iframe.current?.contentWindow,
        getAvailable: () => latest().available,
        getTheme: () => readTheme(container.current),
        getVisible: readVisible,
        getCommandView: (command) => latest().commandView(command),
        sessionRpc: async (method, params) => {
          try {
            return (await sessionRpc(base, created.sid, method, params)).result;
          } catch (error) {
            // A worker that stops during a call ends its sessions too.
            if (live && isApiError(error) && error.status === 503) void renew(created.sid);
            throw error;
          }
        },
        onBrief: (text, frame) => latest().brief(text, frame),
        onNotify: (type, title) => void toastManager.add({ type, title }),
        onOpenView: (viewId) => latest().openView(viewId),
        onClose: () => latest().close(),
        onClipboardWrite: (text) => {
          const { promise, resolve, reject } = Promise.withResolvers<void>();
          setCopies((queue) => [
            ...queue,
            { id: (queue.at(-1)?.id ?? 0) + 1, text, resolve, reject },
          ]);
          return promise;
        },
        onReady: () => {
          setReady(true);
          latest().ready();
        },
        onTimeout: timedOut,
        onSessionGone: () => latest().reconnect(),
      });
      const receive = (event: MessageEvent) => void controller.handleWindowMessage(event);
      const stopTheme = observeTheme(container.current, controller.sendTheme);
      const syncVisibility = () => controller.sendVisibility(readVisible());
      window.addEventListener("message", receive);
      document.addEventListener("visibilitychange", syncVisibility);
      bridge.current = controller;
      release = () => {
        window.removeEventListener("message", receive);
        document.removeEventListener("visibilitychange", syncVisibility);
        stopTheme();
        if (bridge.current === controller) bridge.current = null;
        controller.dispose("unmount");
        revoke();
      };
      setSession({ ...created, stamp: latest().stamp });
    }
    connect().catch((error: unknown) => {
      if (live) latest().fail(message(error));
    });
    return () => {
      live = false;
      release();
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keeps the companion session alive, and replaces it once the companion has ended it.
  useEffect(() => {
    if (!session) return;
    if (session.stamp !== stamp) void renew(session.sid);
    const timer = window.setInterval(() => void renew(session.sid), RENEW_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [session, stamp]);

  const available = props.available.join();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Tells the sandboxed frame which extensions are enabled.
  useEffect(() => {
    bridge.current?.sendEvent("extensions.changed", {
      available: available ? available.split(",") : [],
    });
  }, [available]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Tells the sandboxed frame when the host shows or hides it.
  useEffect(() => {
    bridge.current?.sendVisibility(isShown(visible));
  }, [visible]);

  return (
    <div ref={container} className={styles.frame}>
      {session && (
        <iframe
          ref={iframe}
          className={styles.iframe}
          src={session.entryUrl}
          title={view.title}
          sandbox="allow-scripts"
          allow={frameFeatures(extension)}
          referrerPolicy="no-referrer"
        />
      )}
      {!ready && (
        <div className={styles.frameOverlay} role="status">
          <LoaderCircle className="motion-safe:animate-spin" />
          {gt`Opening ${{ title: view.title }}…`}
        </div>
      )}
      {copies[0] && (
        <CopyDialog
          key={copies[0].id}
          name={extension.name}
          copy={copies[0]}
          done={() => setCopies((queue) => queue.slice(1))}
        />
      )}
    </div>
  );
}

function CopyDialog({ name, copy, done }: { name: string; copy: Copy; done: () => void }) {
  const gt = useGT();
  const { text } = copy;
  const cancel = () => {
    copy.reject(bridgeError("CLIPBOARD_DENIED", "The copy was cancelled."));
    done();
  };
  const confirm = () => {
    void navigator.clipboard
      .writeText(text)
      .then(copy.resolve, () =>
        copy.reject(bridgeError("CLIPBOARD_FAILED", "The clipboard is unavailable.")),
      );
    done();
  };
  return (
    <Dialog label={gt`Let ${{ name }} copy this text?`} icon={<Clipboard />} close={cancel}>
      <pre className={styles.clipPreview}>{text}</pre>
      <div className={styles.dialogActions}>
        <Button size="sm" variant="outline" onClick={cancel}>
          {gt`Cancel`}
        </Button>
        <Button size="sm" onClick={confirm}>
          {gt({ context: "verb, copy to clipboard" })`Copy`}
        </Button>
      </div>
    </Dialog>
  );
}
