// Keep this module independent of React and T3 services. It runs before the normal boot imports.
type Release = { version: string; build: string };
type Status = {
  phase: "idle" | "building" | "applying";
  error: string;
  ready: string | null;
  build: string | null;
  pin: string;
  processing: boolean;
  /** The companion is about to stop, replace itself and come back at a new address. */
  restarting?: boolean;
};
type Request = (action?: string, body?: object) => Promise<Status>;
const key = "t3-extensions:desktop-update";
const delay = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

async function connect(): Promise<Request> {
  const info = await fetch("./studio-connect.json", {
    cache: "no-store",
    signal: AbortSignal.timeout(4000),
  }).then((response) => response.json());
  if (!/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/$/.test(info.url))
    throw Error("Start the Tools companion to prepare an update.");
  return async (action, body) => {
    const response = await fetch(info.url + "upstream" + (action ? "/" + action : ""), {
      method: action ? "POST" : "GET",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      ...(action ? { body: JSON.stringify(body) } : {}),
    });
    const status = await response.json();
    if (!response.ok) throw Error(status.error || "Tools could not finish the update.");
    return status;
  };
}

export async function prepareRelease(
  current: string,
  version: string,
  request: Request,
  pause = delay,
): Promise<Release> {
  let state = await request("stage", { current, version });
  for (let attempts = 0; state.phase === "building" && attempts < 900; attempts++) {
    await pause(1000);
    state = await request();
  }
  if (state.phase !== "idle" || state.error || state.ready !== "v" + version || !state.build)
    throw Error(state.error || "Tools could not verify this T3 release.");
  if (state.processing) throw Error("Wait for media work to finish.");
  return { version, build: state.build };
}

/**
 * Waits for the companion to come back after it replaced itself. It returns with a new build, or
 * with an error when it kept or restored the previous release.
 */
export async function waitForRestart(
  build: string,
  open = connect,
  pause = delay,
): Promise<Status> {
  for (let attempts = 0; attempts < 90; attempts++) {
    await pause(1000);
    try {
      const state = await (await open())();
      if (state.phase === "idle" && (state.build !== build || state.error)) return state;
    } catch {
      // Offline until the new companion publishes its address.
    }
  }
  throw Error("The companion did not come back. Start it again to finish or undo the update.");
}

export async function activateRelease(
  release: Release,
  current: string,
  request: Request,
  pause = delay,
  restarted = waitForRestart,
) {
  if (release.version !== current) return false;
  const tag = "v" + current;
  let state = await request();
  if (state.phase === "idle" && state.pin !== tag) {
    if (state.processing || state.ready !== tag || state.build !== release.build) return false;
    state = await request("apply", { version: release.version, build: release.build });
    if (state.restarting) state = await restarted(release.build);
  }
  for (let attempts = 0; state.phase === "applying" && attempts < 100; attempts++) {
    await pause(300);
    state = await request();
  }
  return state.phase === "idle" && !state.error && state.pin === tag;
}

export async function stageDesktopUpdate(current: string, version: string) {
  const release = await prepareRelease(current, version, await connect());
  localStorage.setItem(key, JSON.stringify({ ...release, expires: Date.now() + 30 * 60 * 1000 }));
}

export function forgetDesktopUpdate() {
  try {
    localStorage.removeItem(key);
  } catch {
    /* Storage can be disabled. */
  }
}

export async function finishDesktopUpdate() {
  let consume = false;
  try {
    const pending = localStorage.getItem(key);
    if (!pending || !window.desktopBridge) return;
    const release: Release & { expires: number } = JSON.parse(pending);
    if (!(release.expires > Date.now())) {
      forgetDesktopUpdate();
      return false;
    }
    const desktop = await Promise.race([
      window.desktopBridge.getUpdateState(),
      delay(4000).then(() => null),
    ]);
    if (!desktop || desktop.currentVersion !== release.version) return;
    consume = true;
    if (await activateRelease(release, desktop.currentVersion, await connect())) {
      forgetDesktopUpdate();
      window.location.reload();
      return true;
    }
  } catch {
    // Let the existing frontend start even if the companion is offline.
  } finally {
    if (consume) forgetDesktopUpdate();
  }
  return false;
}
