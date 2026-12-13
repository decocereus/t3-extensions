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
  assert.equal(state.toolHostKey(base, "env:thread-1", 0), state.toolHostKey(base, "env:thread-1", 0));
  assert.notEqual(
    state.toolHostKey(base, "env:thread-1", 0),
    state.toolHostKey(base, "env:thread-2", 0),
  );
  assert.equal(state.toolFrameKey("proj-1", "studio.main"), "proj-1:studio.main");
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
