import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Imports only types, so Node executes it directly without a bundler or T3 checkout.
const state = await import("./web/toolThreadState.ts");

const project = (id, name = id) => ({ id, name, path: `/library/${id}` });

const studio = (changes = {}) => ({
  id: "studio",
  aliases: ["decocereus.studio"],
  name: "Studio",
  version: "1.0.0",
  digest: "a".repeat(64),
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
    digest: "b".repeat(64),
    contributes: {
      views: [{ id: "clips.main", title: "Clips", order: 20 }],
      commands: [{ id: "clips.open", title: "Open Clips", view: "clips.main" }],
    },
    ...changes,
  });

test("Scoped binding resolves matching library, project, and enabled view", () => {
  const launch = project("proj-launch", "Launch");
  const other = project("proj-other", "Other");
  const resolved = state.resolveToolThreadState({
    libraryId: "lib-1",
    projects: [other, launch],
    extensions: [studio(), clips()],
    binding: { libraryId: "lib-1", projectId: "proj-launch", viewId: "clips.main" },
    handoff: null,
  });
  assert.equal(resolved.status, "ready");
  assert.equal(resolved.project.id, "proj-launch");
  assert.equal(resolved.active.view.id, "clips.main");
  assert.equal(resolved.viewId, "clips.main");
  assert.equal(resolved.returnTarget, null);
});

test("Library mismatch never falls back to matching project ID or default project", () => {
  const resolved = state.resolveToolThreadState({
    libraryId: "lib-other",
    projects: [project("proj-1", "Same ID in another library")],
    extensions: [studio(), clips()],
    binding: { libraryId: "lib-1", projectId: "proj-1", viewId: "studio.main" },
    handoff: null,
  });
  assert.equal(resolved.status, "library-mismatch");
  assert.equal(resolved.boundLibraryId, "lib-1");
  assert.equal(resolved.currentLibraryId, "lib-other");
  assert.equal(resolved.viewId, "studio.main");
});

test("Missing project never falls back to projects[0] or an empty library error", () => {
  const withOther = state.resolveToolThreadState({
    libraryId: "lib-1",
    projects: [project("proj-default", "Default")],
    extensions: [studio()],
    binding: { libraryId: "lib-1", projectId: "proj-deleted", viewId: "studio.main" },
    handoff: null,
  });
  assert.equal(withOther.status, "project-missing");
  assert.equal(withOther.projectId, "proj-deleted");

  const emptyLibrary = state.resolveToolThreadState({
    libraryId: "lib-1",
    projects: [],
    extensions: [studio()],
    binding: { libraryId: "lib-1", projectId: "proj-deleted", viewId: "studio.main" },
    handoff: null,
  });
  assert.equal(emptyLibrary.status, "project-missing");
  assert.equal(emptyLibrary.projectId, "proj-deleted");
});

test("Disabled or uninstalled bound extension never falls back to another enabled editor", () => {
  const launch = project("proj-1", "Launch");
  const disabled = state.resolveToolThreadState({
    libraryId: "lib-1",
    projects: [launch],
    extensions: [studio({ enabled: true }), clips({ enabled: false, status: "disabled" })],
    binding: { libraryId: "lib-1", projectId: "proj-1", viewId: "clips.main" },
    handoff: null,
  });
  assert.equal(disabled.status, "extension-disabled");
  assert.equal(disabled.extension.id, "clips");
  assert.equal(disabled.view.id, "clips.main");
  assert.equal(disabled.project.id, "proj-1");

  const missing = state.resolveToolThreadState({
    libraryId: "lib-1",
    projects: [launch],
    extensions: [studio({ enabled: true })],
    binding: { libraryId: "lib-1", projectId: "proj-1", viewId: "clips.main" },
    handoff: null,
  });
  assert.equal(missing.status, "extension-missing");
  assert.equal(missing.viewId, "clips.main");
  assert.equal(missing.project.id, "proj-1");

  // Re-enabling Clips restores the bound view automatically.
  const restored = state.resolveToolThreadState({
    libraryId: "lib-1",
    projects: [launch],
    extensions: [studio({ enabled: true }), clips({ enabled: true })],
    binding: { libraryId: "lib-1", projectId: "proj-1", viewId: "clips.main" },
    handoff: null,
  });
  assert.equal(restored.status, "ready");
  assert.equal(restored.active.view.id, "clips.main");
});

test("Handoff from Clips to Studio keeps the same project and enables returning to Clips", () => {
  const binding = { libraryId: "lib-1", projectId: "proj-1", viewId: "clips.main" };
  const extensions = [studio(), clips()];
  const projects = [project("proj-1", "Launch")];

  const toStudio = state.resolveHandoffTarget(binding, extensions, "studio.main");
  assert.equal(toStudio.accepted, true);
  assert.deepEqual(toStudio.handoff, { forBindingViewId: "clips.main", viewId: "studio.main" });

  const handedOff = state.resolveToolThreadState({
    libraryId: "lib-1",
    projects,
    extensions,
    binding,
    handoff: toStudio.handoff,
  });
  assert.equal(handedOff.status, "ready");
  assert.equal(handedOff.project.id, "proj-1");
  assert.equal(handedOff.active.view.id, "studio.main");
  assert.deepEqual(handedOff.returnTarget, { viewId: "clips.main", title: "Clips" });

  // Disabled or unknown targets are rejected without switching.
  assert.deepEqual(state.resolveHandoffTarget(binding, [clips()], "studio.main"), {
    accepted: false,
  });

  // Navigating back via view ID or alias clears the handoff.
  assert.deepEqual(state.resolveHandoffTarget(binding, extensions, "clips.main"), {
    accepted: true,
    handoff: null,
  });
  assert.deepEqual(state.resolveHandoffTarget(binding, extensions, "decocereus.clips"), {
    accepted: true,
    handoff: null,
  });

  // If the handed-off target is later disabled, recovery still offers returning to Clips.
  const disabledTarget = state.resolveToolThreadState({
    libraryId: "lib-1",
    projects,
    extensions: [studio({ enabled: false, status: "disabled" }), clips()],
    binding,
    handoff: toStudio.handoff,
  });
  assert.equal(disabledTarget.status, "extension-disabled");
  assert.equal(disabledTarget.extension.id, "studio");
  assert.deepEqual(disabledTarget.returnTarget, { viewId: "clips.main", title: "Clips" });

  // An external change to binding.viewId drops any stale handoff cleanly.
  const reboundView = state.resolveToolThreadState({
    libraryId: "lib-1",
    projects,
    extensions,
    binding: { ...binding, viewId: "studio.main" },
    handoff: toStudio.handoff,
  });
  assert.equal(reboundView.status, "ready");
  assert.equal(reboundView.returnTarget, null);
});

test("Project rebinding updates only the thread binding and upserts newly created projects", () => {
  const initial = { libraryId: "lib-old", projectId: "proj-old", viewId: "clips.main" };
  const rebound = state.rebindProject(initial, "lib-new", "proj-created");
  assert.deepEqual(rebound, {
    libraryId: "lib-new",
    projectId: "proj-created",
    viewId: "clips.main",
  });

  const created = project("proj-created", "Created");
  const updatedList = state.upsertProject([project("proj-a", "A")], created);
  assert.deepEqual(
    updatedList.map((item) => item.id),
    ["proj-a", "proj-created"],
  );
  const renamed = { ...created, name: "Renamed" };
  assert.equal(state.upsertProject(updatedList, renamed)[1].name, "Renamed");
});

test("Host and frame keys remain stable across chat toggles", () => {
  const base = "http://127.0.0.1:43210/" + "a".repeat(64) + "/";
  assert.equal(
    state.toolHostKey(base, "env:thread-1", 0),
    state.toolHostKey(base, "env:thread-1", 0),
  );
  assert.notEqual(
    state.toolHostKey(base, "env:thread-1", 0),
    state.toolHostKey(base, "env:thread-2", 0),
  );
  assert.equal(state.toolFrameKey("proj-1", "studio.main"), "proj-1:studio.main");
});

test("A split aims for 46% chat and keeps both minimums when they fit", () => {
  const share = state.readChatShare(null);
  assert.equal(1600 - state.splitToolWidth(1600, share), 1600 * 0.46);
  // At 1000px the default is already wide enough, and at 920px both sides are at their minimum.
  assert.equal(Math.round(1000 - state.splitToolWidth(1000, share)), 460);
  assert.equal(state.splitToolWidth(920, share), 480);
  for (const saved of [0.01, share, 0.99])
    for (const available of [920, 1100, 1440, 2560]) {
      const tool = state.splitToolWidth(available, saved);
      assert.ok(tool >= 480 && available - tool >= 440, `${saved} of ${available}`);
    }
  // Below that neither side can overflow the pane or disappear.
  for (const available of [320, 600, 800, 919]) {
    const tool = state.splitToolWidth(available, share);
    assert.ok(tool > available / 2 && tool < available * 0.53, `${available}`);
  }
});

test("A saved split is capped in a smaller pane and returns in a larger one", () => {
  const share = state.chatShareFor(2000, 1500);
  assert.equal(state.splitToolWidth(2000, share), 1500);
  assert.equal(state.splitToolWidth(1000, share), 560);
  assert.equal(state.splitToolWidth(2000, share), 1500);
  // A drag past a limit saves the limit.
  assert.equal(state.splitToolWidth(1200, state.chatShareFor(1200, 5000)), 760);
  assert.equal(state.splitToolWidth(1200, state.chatShareFor(1200, 0)), 480);
});

test("Damaged split sizes fall back to the default", () => {
  const share = state.readChatShare(null);
  for (const saved of ["", "wide", "NaN", "Infinity", "-0.4", "0", "1", "860"])
    assert.equal(state.readChatShare(saved), share, saved);
  assert.equal(state.readChatShare("0.6"), 0.6);
});

test("The browser's split limits match the divider's", () => {
  const { min, max } = Math;
  const clamp = (low, value, high) => max(low, min(value, high));
  for (const available of [500, 919, 920, 1000, 1440, 2560])
    for (const share of [0.05, 0.46, 0.7, 0.95]) {
      const basis = state
        .splitToolBasis(share)
        .replace(/([\d.]+)%/g, (_, percent) => String((percent / 100) * available))
        .replaceAll("px", "");
      const width = Function("min", "max", "clamp", `return ${basis}`)(min, max, clamp);
      assert.ok(
        Math.abs(width - state.splitToolWidth(available, share)) < 0.01,
        `${share} of ${available}`,
      );
    }
});

test("A tool splits only while its chat is open and the pane has room", () => {
  assert.equal(state.toolLayout({ chatOpen: false }), "primary");
  assert.equal(state.toolLayout({ chatOpen: true }), "split");
  assert.equal(state.toolLayout({ chatOpen: true, narrow: false }), "split");
  assert.equal(state.toolLayout({ chatOpen: true, narrow: true }), "primary");
});

test("The close button names the shown tool, even while its extension is off", () => {
  const extensions = [studio(), clips({ enabled: false, status: "disabled" })];
  assert.equal(state.toolViewTitle(extensions, "studio.main"), "Studio");
  assert.equal(state.toolViewTitle(extensions, "clips.main"), "Clips");
  assert.equal(state.toolViewTitle(extensions, "gone.main"), undefined);
});

test("Every tool-thread state can close to the chat", () => {
  const workspace = readFileSync(new URL("./web/Workspace.tsx", import.meta.url), "utf8");
  const component = (name) => {
    const body = workspace.split(`function ${name}(`)[1];
    assert.ok(body, name);
    return body.split("\n}\n")[0];
  };
  // Disconnected, loading or failed, then loaded or recovering.
  assert.match(component("Workspace"), /<ClosableTool\b[^>]*\bclose=\{props\.close\}/);
  assert.match(component("ToolLibraryHost"), /<ClosableTool\b[^>]*\bclose=\{close\}/);
  assert.match(component("ToolWorkspace"), /<CloseTool\b[^>]*\bclose=\{close\}/);
  // The divider closes the tool. Only the Chat button hides the chat.
  assert.match(component("Workspace"), /<SplitResize\b[^>]*\bcollapse=\{props\.close\}/);
  assert.equal(workspace.match(/toolThread\.toggleChat/g).length, 1);
  assert.equal(
    workspace.match(/\bvisible=\{props\.visible \?\? true\}/g).length,
    workspace.match(/<ExtensionFrame\b/g).length,
  );
});

test("Workspace tool-thread implementation preserves lint and CSS guardrails", () => {
  const workspace = readFileSync(new URL("./web/Workspace.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("./web/host.module.css", import.meta.url), "utf8");

  assert.doesNotMatch(workspace, /\buseMemo\b|\buseCallback\b|\bReact\.memo\b/);
  assert.doesNotMatch(workspace, /<Button\b[^>]*\bclassName=/);
  assert.match(workspace, /import type \{ ToolBinding \} from "\.\/toolThreads"/);
  assert.match(workspace, /<ToolGlyph viewId=\{[^}]+\} size=\{16\} \/>/);
  assert.match(css, /\.dialogTitle:has\(~ \.dialogClose\)/);
  assert.match(css, /\.studio\[data-layout="primary"\]/);
});

test("A divider drag keeps the pointer from its pane's iframes until the drag ends", () => {
  const resize = readFileSync(new URL("./web/Resize.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("./web/host.module.css", import.meta.url), "utf8");

  assert.match(css, /\.studio\[data-resizing\] iframe \{\s*pointer-events: none;\s*\}/);
  const down = resize.split("onPointerDown={")[1];
  assert.ok(down);
  // The shield goes up in the press itself, before any move can reach an iframe.
  const shield = down.indexOf("shield(box)");
  assert.ok(shield !== -1 && shield < down.indexOf("const move"));
  for (const end of ['"pointerup"', '"pointercancel"', '"blur"', '"lostpointercapture"'])
    assert.match(down, new RegExp(`addEventListener\\(${end}`), end);
  assert.match(down, /event\.buttons & 1/);
  assert.match(resize, /useEffect\(\s*\(\) => \(\) => \{\s*stopDrag\.current\?\.\(\);/);
});

test("Only enabled, approved native Studio identifies itself on a brief", () => {
  const frame = new File(["frame"], "frame.png");
  const sent = (extension) => {
    const calls = [];
    state.forwardBrief((...args) => calls.push(args), extension)("Edit studio.main", frame);
    return calls;
  };
  assert.deepEqual(sent(studio()), [["Edit studio.main", frame, "studio"]]);
  for (const other of [
    clips(),
    studio({ id: "other", aliases: ["studio"] }),
    studio({ enabled: false }),
    studio({ trust: "sandboxed" }),
    studio({ nativeApproved: false }),
  ])
    assert.deepEqual(sent(other), [["Edit studio.main", frame]]);

  // Both frames must go through the check rather than pass the raw callback.
  const workspace = readFileSync(new URL("./web/Workspace.tsx", import.meta.url), "utf8");
  assert.equal(
    workspace.match(/\bbrief=\{forwardBrief\(/g).length,
    workspace.match(/<ExtensionFrame\b/g).length,
  );
});

test("A thread attaches to the tool it shows, once every part of the binding is known", () => {
  const binding = state.attachableBinding("lib-1", "proj-1", "clips.main");
  assert.deepEqual(binding, { libraryId: "lib-1", projectId: "proj-1", viewId: "clips.main" });
  const resolved = state.resolveToolThreadState({
    libraryId: "lib-1",
    projects: [project("proj-0"), project("proj-1")],
    extensions: [studio(), clips()],
    binding,
    handoff: null,
  });
  assert.equal(resolved.status, "ready");
  assert.equal(resolved.project.id, "proj-1");
  assert.equal(resolved.active.view.id, "clips.main");

  for (const parts of [
    ["", "proj-1", "clips.main"],
    ["lib-1", "", "clips.main"],
    ["lib-1", "proj-1", ""],
  ])
    assert.equal(state.attachableBinding(...parts), null);
});
