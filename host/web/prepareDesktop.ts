import type { DesktopBridge } from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";
import { toastManager } from "~/components/ui/toast";
import { ensureLocalApi } from "~/localApi";
import { stageDesktopUpdate, forgetDesktopUpdate } from "./desktopSync";

export async function prepareDesktop(bridge: DesktopBridge, expected?: string) {
  const state = await bridge.getUpdateState();
  const target = expected ?? state.downloadedVersion ?? state.availableVersion;
  if (
    !target ||
    target === state.currentVersion ||
    (state.downloadedVersion && state.downloadedVersion !== target)
  )
    return expected;
  forgetDesktopUpdate();
  const m = await getMessages();
  const toast = toastManager.add({
    type: "loading",
    title: m(msg("Preparing Tools for the T3 update…")),
    description: m(
      msg("Checking the matching release for your enabled tools. T3 will restart when ready."),
    ),
    timeout: 0,
  });
  try {
    await stageDesktopUpdate(state.currentVersion, target);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    const proceed = await ensureLocalApi().dialogs.confirm(
      m(
        msg(
          "Tools could not prepare this release. Install T3 Code anyway? You may need to use View → Restore Bundled Frontend until Tools is compatible.",
        ),
      ) +
        "\n\n" +
        reason,
    );
    if (!proceed) throw Error(m(msg("T3 Code and Tools were left unchanged.")), { cause: error });
  } finally {
    toastManager.close(toast);
  }
  return target;
}
