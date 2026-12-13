import { useEffect, useSyncExternalStore, type ReactNode } from "react";
import { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { EyeOff, LoaderCircle, TriangleAlert, X } from "lucide-react";
import { ComposerBanner } from "~/components/chat/ComposerBanner";
import { Button } from "~/components/ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "~/components/ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { isElectron } from "~/env";
import { tunnelsEnvironmentLoopback } from "~/browser/browserTargetResolver";
import { useClientSettings } from "~/hooks/useSettings";
import { readEnvironment } from "~/state/environments";
import { formatShortTimestamp } from "~/timestampFormat";
import { viewName } from "./contextNote.ts";
import { createToolContexts, type Phase, type ShareView } from "./contextShares.ts";
import { callStudio, readLibrary } from "./contextStudio.ts";
import { toolThreads } from "./NativeTools";
import { ToolGlyph } from "./ToolArt";
import { connectToolRelay, threadHash } from "./toolRelay";
import { threadEnvironment } from "./toolRelayPool";

export { stripToolContext } from "./contextNote.ts";

const request: typeof fetch = (...args) => fetch(...args);

/**
 * Whether the thread runs on another computer, as T3 knows it before any connection. Only a target
 * whose localhost this device reaches counts as this computer. A saved route can still lead back
 * here, so every other target stays unknown until a share connects and finds out.
 */
function threadRemote(threadKey: string): boolean | undefined {
  const id = threadEnvironment(threadKey);
  const environment = id && isElectron ? readEnvironment(EnvironmentId.make(id)) : undefined;
  if (!environment) return undefined;
  return tunnelsEnvironmentLoopback(environment.entry.target) ? undefined : false;
}

const contexts = createToolContexts({
  studio: (call, options) => callStudio(request, call, options),
  library: (signal) => readLibrary(request, signal),
  binding: (threadKey) => toolThreads.get(threadKey)?.binding ?? null,
  remote: threadRemote,
  connect: connectToolRelay,
  hash: threadHash,
  random: (bytes) =>
    Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join(""),
  now: () => Date.now(),
  wait: (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      const stop = () => {
        window.clearTimeout(timer);
        reject(signal?.reason);
      };
      const timer = window.setTimeout(() => {
        signal?.removeEventListener("abort", stop);
        resolve();
      }, ms);
      signal?.addEventListener("abort", stop, { once: true });
    }),
});
if (typeof window !== "undefined") window.addEventListener("pagehide", () => contexts.stopAll());
// Another project, another tool or no tool at all ends the thread's shares at once.
toolThreads.subscribe(() => contexts.follow());

// One choice for this device: whether messages in a tool thread say which tool is open.
const NOTE_KEY = "t3-tools:context-note";
const noteListeners = new Set<() => void>();
let noteChoice: boolean | undefined;
function readNoteChoice() {
  if (noteChoice === undefined)
    try {
      noteChoice = localStorage.getItem(NOTE_KEY) !== "off";
    } catch {
      noteChoice = true;
    }
  return noteChoice;
}
function chooseNote(on: boolean) {
  noteChoice = on;
  try {
    localStorage.setItem(NOTE_KEY, on ? "on" : "off");
  } catch {
    // The choice still holds until the app restarts.
  }
  for (const listener of noteListeners) listener();
}
function subscribeNote(listener: () => void) {
  noteListeners.add(listener);
  return () => void noteListeners.delete(listener);
}

/**
 * Adds what the user shared to a message that is being sent, or returns the same text. It never
 * changes the draft, and it never throws.
 */
export function withToolContext(threadKey: string, text: string): string {
  try {
    return contexts.annotate(threadKey, text, { view: readNoteChoice() });
  } catch {
    return text;
  }
}

/**
 * Returns a note that withToolContext added earlier if it may still be sent, or "". Call it right
 * before a delayed send or a queued edit goes out. It never throws.
 */
export function keepToolContext(threadKey: string, note: string): string {
  try {
    return contexts.keep(threadKey, note);
  } catch {
    return "";
  }
}

export function useToolContext({
  threadKey,
  viewId,
  visible,
}: {
  threadKey: string;
  viewId: string | undefined;
  visible: boolean;
}): {
  chip: ReactNode;
  acceptBrief: (text: string, frame: File, extensionId?: string) => boolean;
} {
  const { share } = useSyncExternalStore(contexts.subscribe, () => contexts.get(threadKey));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Tells the share store which chats are open, so a share ends after its last chat closes.
  useEffect(() => contexts.mount(threadKey, { viewId, visible }), [threadKey, viewId, visible]);
  return {
    chip: share ? (
      <ShareChip
        share={share}
        stop={() => contexts.stop(threadKey)}
        retry={() => contexts.retry(threadKey)}
      />
    ) : viewId ? (
      <ViewToggle viewId={viewId} />
    ) : null,
    acceptBrief: (text, _frame, extensionId) => contexts.accept(threadKey, text, extensionId),
  };
}

function ViewToggle({ viewId }: { viewId: string }) {
  const gt = useGT();
  const on = useSyncExternalStore(subscribeNote, readNoteChoice);
  const name = viewName(viewId);
  return (
    <div className="mb-1 flex px-1">
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="micro"
              variant="ghost-muted"
              aria-pressed={on}
              aria-label={gt`Mention ${{ name }} in messages`}
              onClick={() => chooseNote(!on)}
            />
          }
        >
          {on ? <ToolGlyph viewId={viewId} /> : <EyeOff />}
          {name}
        </TooltipTrigger>
        <TooltipPopup side="top">
          {on
            ? gt`Your messages tell the agent that ${{ name }} is linked to this chat and whether its project is available. When T3 knows, they also say whether the agent runs on this computer. Nothing in ${{ name }} is shared. Click to leave this out.`
            : gt`Your messages do not mention ${{ name }}. Click to include it.`}
        </TooltipPopup>
      </Tooltip>
    </div>
  );
}

const clock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${(Math.floor((seconds % 60) * 10) / 10).toFixed(1).padStart(4, "0")}`;

function ShareChip({
  share,
  stop,
  retry,
}: {
  share: ShareView;
  stop: () => void;
  retry: () => void;
}) {
  const gt = useGT();
  const { phase, shot, count, machine, remote, busy, older } = share;
  const pending = phase === "connecting" || phase === "reconnecting" || phase === "stopping";
  const warning = !pending && phase !== "ready";
  const status = usePhaseLabel(phase);
  const title = gt`Shot ${{ shot }} of ${{ count }}`;
  const stopLabel = warning && !older ? gt`Dismiss` : gt`Stop sharing`;
  return (
    <div className="@container mb-1.5 flex min-w-0 px-1">
      <ComposerBanner.Root detached width="content" variant={warning ? "warning" : "default"}>
        <ComposerBanner.Row>
          <ComposerBanner.Icon className={warning ? "text-warning" : undefined}>
            {pending ? (
              <LoaderCircle className="animate-spin motion-reduce:animate-none" />
            ) : warning ? (
              <TriangleAlert />
            ) : (
              <ToolGlyph viewId="studio.main" />
            )}
          </ComposerBanner.Icon>
          <ComposerBanner.Content>
            <Popover>
              <PopoverTrigger
                render={
                  <button
                    type="button"
                    className="flex min-w-0 cursor-pointer items-center rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  />
                }
              >
                <span className="flex-none font-medium">{title}</span>
                <span className="hidden flex-none items-center text-muted-foreground tabular-nums @sm:inline-flex">
                  <ComposerBanner.Separator />
                  {clock(share.time)}
                </span>
                {machine ? (
                  <span className="hidden min-w-0 items-center text-muted-foreground @md:inline-flex">
                    <ComposerBanner.Separator />
                    <span className="max-w-40 truncate">{machine}</span>
                  </span>
                ) : null}
                <ComposerBanner.Separator />
                <span role="status" className="truncate text-muted-foreground">
                  {status}
                </span>
              </PopoverTrigger>
              <PopoverPopup side="top" align="start" width="md" padding="compact">
                <div className="grid gap-2 text-xs/5">
                  <PopoverTitle>{gt`Shared from Studio`}</PopoverTitle>
                  <p className="text-muted-foreground">
                    {title} · {clock(share.time)}
                    {machine ? ` · ${machine}` : null}
                  </p>
                  <ShareDetails share={share} />
                  {older > 0 ? (
                    <p>{gt`The agent can still use earlier shared shots: ${{ older }}.`}</p>
                  ) : null}
                  {busy && phase !== "stopping" ? (
                    <p>{gt`Studio is still finishing a request from the agent.`}</p>
                  ) : null}
                  {remote && phase === "ready" ? (
                    <p>{gt`Exports are saved on this device, not on ${{ machine }}.`}</p>
                  ) : null}
                </div>
              </PopoverPopup>
            </Popover>
          </ComposerBanner.Content>
          <ComposerBanner.Actions className="flex-nowrap">
            {share.canRetry ? (
              <Button size="micro" variant="ghost" onClick={retry}>
                {gt`Try again`}
              </Button>
            ) : null}
            {phase === "stopping" ? null : (
              <Tooltip>
                <TooltipTrigger
                  render={<ComposerBanner.Dismiss aria-label={stopLabel} onClick={stop} />}
                >
                  <X className="size-3.5" />
                </TooltipTrigger>
                <TooltipPopup side="top">{stopLabel}</TooltipPopup>
              </Tooltip>
            )}
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </div>
  );
}

function usePhaseLabel(phase: Phase): string {
  const gt = useGT();
  switch (phase) {
    case "connecting":
      return gt`Connecting`;
    case "ready":
      return gt`Shared with agent`;
    case "reconnecting":
      return gt`Reconnecting`;
    case "approval":
      return gt`Needs approval`;
    case "changed":
      return gt`Cut changed`;
    case "switched":
      return gt`Project changed`;
    case "expired":
    case "ended":
      return gt`Sharing ended`;
    case "disconnected":
      return gt`Not connected`;
    case "failed":
      return gt`Could not share`;
    case "stopping":
      return gt`Stopping`;
  }
}

function ShareDetails({ share }: { share: ShareView }) {
  const gt = useGT();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { phase, place, detail, expiresAt } = share;
  const machine = place === "agent" && share.machine ? share.machine : gt`this device`;
  const until = formatShortTimestamp(new Date(expiresAt).toISOString(), timestampFormat);
  switch (phase) {
    case "connecting":
      return (
        <p>{gt`Checking Studio and the agent's machine. A message sent now includes only the image.`}</p>
      );
    case "ready":
      return (
        <p>
          {gt`Your next message gives the agent this shot. It can then view and edit this cut until you stop sharing, you edit the cut yourself, or it is ${{ until }}.`}
        </p>
      );
    case "reconnecting":
      return (
        <p>
          {gt`The connection dropped. Sharing resumes when it returns, unless you stop it. A message sent now includes only the image.`}
        </p>
      );
    case "approval":
      return (
        <p>
          {gt`The agent cannot use this shot. Open Extensions on ${{ machine }}, enable Studio and allow agent access. Then try again.`}
        </p>
      );
    case "changed":
      return (
        <p>
          {gt`This cut changed after you shared it, so the agent cannot use this shot. Choose Ask agent in Studio to share it again.`}
        </p>
      );
    case "switched":
      return (
        <p>
          {gt`This chat now opens another project or tool, so the agent cannot use this shot. Choose Ask agent in Studio to share again.`}
        </p>
      );
    case "expired":
      return (
        <p>
          {gt`The agent cannot use this shot any more. Sharing ends after an hour, or when Studio closes. Choose Ask agent in Studio to share again.`}
        </p>
      );
    case "ended":
      return (
        <p>
          {gt`The agent's machine ended this share, so the agent cannot use this shot. Try again, then send another message.`}
        </p>
      );
    case "disconnected":
    case "failed":
      return (
        <>
          <p>{gt`The agent cannot use this shot. A message sent now includes only the image.`}</p>
          {detail ? <p>{detail}</p> : null}
        </>
      );
    case "stopping":
      return (
        <p>
          {gt`New requests are blocked. Studio is finishing the last one, which can still change the cut.`}
        </p>
      );
  }
}
