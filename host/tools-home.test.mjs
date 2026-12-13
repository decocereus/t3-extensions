import test from "node:test";
import assert from "node:assert/strict";

// This module imports only types, so Node runs it without a bundler or a T3 checkout.
const home = await import("./web/home.ts");

const BASE = `http://127.0.0.1:43210/${"a".repeat(64)}/`;
const launch = { id: "default", name: "Launch", path: "/private/launch" };
const films = { id: "films", name: "Brand films", path: "/private/films" };
const studio = (changes = {}) => ({
  id: "studio",
  name: "Studio",
  enabled: true,
  status: "idle",
  contributes: { views: [{ id: "studio.main", title: "Studio" }] },
  ...changes,
});
const library = (changes = {}) => ({
  libraryId: "library",
  revision: 3,
  projects: [launch, films],
  extensions: [studio()],
  ...changes,
});
const online = (changes) => ({ status: "ready", base: BASE, library: library(changes) });
const failure = (status) => Object.assign(new Error("Refused"), { status, code: "X" });
const connection = (changes = {}) => ({
  connect: async () => ({ url: BASE }),
  capabilities: async () => ({ protocol: 2 }),
  library: async () => library(),
  ...changes,
});
const rejects = (error) => async () => {
  throw error;
};
const target = {
  libraryId: "library",
  project: launch,
  tool: { extension: studio(), view: { id: "studio.main", title: "Studio" } },
};

// Runs a draft and records what it asked the companion and T3 to do.
async function start(draft, { companion = online(), onCreate = async () => {} } = {}) {
  const seen = { projects: [], threads: [] };
  const result = await home
    .startThread(
      { target, projectKey: "env:app", title: " Studio: Launch ", ...draft },
      {
        read: async () => companion,
        createProject: async (base, name) => {
          assert.equal(base, companion.base);
          const project = { id: "new-" + (seen.projects.length + 1), name, path: "/private/new" };
          seen.projects.push(project);
          return project;
        },
        onProject: (project) => (seen.made = project),
        onCreate: async (input) => {
          seen.threads.push(input);
          await onCreate(input);
        },
      },
    )
    .catch((error) => error.message);
  return { ...seen, result };
}

test("Every companion failure becomes a status", async () => {
  const read = (changes) => home.readCompanion(connection(changes), 2);
  assert.deepEqual(await read(), { status: "ready", base: BASE, library: library() });
  assert.deepEqual(await read({ connect: rejects(new TypeError("Failed to fetch")) }), {
    status: "offline",
  });
  // A crashed companion leaves its connection file behind.
  assert.deepEqual(await read({ capabilities: rejects(new TypeError("Failed to fetch")) }), {
    status: "offline",
  });
  assert.deepEqual(await read({ capabilities: async () => ({ protocol: 1 }) }), {
    status: "outdated",
    base: BASE,
  });
  assert.equal((await read({ capabilities: rejects(failure(404)) })).status, "outdated");
  assert.deepEqual(await read({ library: rejects(failure(500)) }), {
    status: "failed",
    base: BASE,
    error: "Refused",
  });
});

test("Only a loopback companion address is used", async () => {
  for (const url of [
    "https://example.com/",
    BASE + "extra",
    BASE.replace("127.0.0.1", "0.0.0.0"),
    1,
  ])
    assert.deepEqual(await home.readCompanion(connection({ connect: async () => ({ url }) }), 2), {
      status: "offline",
    });
});

test("Idle polls keep the current state, and late answers are ignored", () => {
  const current = online();
  assert.equal(home.settle(current, online()), current);
  assert.equal(home.settle(current, online({ revision: 2 })), current);
  const next = online({ revision: 4 });
  assert.equal(home.settle(current, next), next);
});

test("An outage keeps the last snapshot for display, and an outdated companion drops it", () => {
  const current = online();
  const offline = home.settle(current, { status: "offline" });
  assert.deepEqual(offline, { ...current, status: "offline" });
  assert.equal(home.settle(offline, { status: "offline" }), offline);
  assert.deepEqual(home.settle(offline, online()), current);
  assert.equal(home.settle(current, { status: "outdated", base: BASE }).library, undefined);
});

test("A missing project falls back in order", () => {
  const pick = (...ids) => home.pickProject([launch, films], ids);
  assert.equal(pick("films", "default"), films);
  assert.equal(pick("gone", "films"), films);
  assert.equal(pick(undefined, null), launch);
  assert.equal(home.pickProject([], ["films"]), undefined);
});

test("Recent threads show names only from the library they belong to, and no paths", () => {
  const thread = (key, changes) => ({
    key,
    title: key,
    viewId: "studio.main",
    projectId: "films",
    libraryId: "library",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...changes,
  });
  const rows = home.describeRecent(
    [
      thread("old"),
      thread("new", { updatedAt: "2026-12-02T00:00:00.000Z" }),
      thread("elsewhere", { libraryId: "other", updatedAt: "2026-11-01T00:00:00.000Z" }),
      thread("removed", { viewId: "gone.main", updatedAt: "2026-10-01T00:00:00.000Z" }),
    ],
    library({ extensions: [studio({ enabled: false })] }),
  );
  assert.deepEqual(
    rows.map(({ key, tool, project }) => [key, tool, project]),
    [
      ["new", "Studio", "Brand films"],
      ["old", "Studio", "Brand films"],
      ["elsewhere", "Studio", ""],
      ["removed", "", "Brand films"],
    ],
  );
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  assert.equal(home.describeRecent([thread("offline")], undefined)[0].project, "");
});

test("A new thread uses the chosen media project", async () => {
  const { result, projects, threads } = await start({});
  assert.equal(result, undefined);
  assert.deepEqual(projects, []);
  assert.deepEqual(threads, [
    {
      projectKey: "env:app",
      title: "Studio: Launch",
      libraryId: "library",
      projectId: "default",
      viewId: "studio.main",
    },
  ]);
});

test("Nothing is created from an old snapshot or against another library", async () => {
  const blocked = [
    [{ ...online(), status: "offline" }, "unavailable"],
    [{ ...online(), status: "failed" }, "unavailable"],
    [{ status: "outdated", base: BASE }, "unavailable"],
    [online({ libraryId: "other" }), "library-changed"],
    [online({ extensions: [studio({ enabled: false })] }), "tool-off"],
    [online({ extensions: [] }), "tool-off"],
  ];
  for (const [companion, reason] of blocked)
    for (const newProject of [undefined, { name: "Teaser" }]) {
      const { result, projects, threads } = await start({ newProject }, { companion });
      assert.deepEqual(
        { result, projects, threads },
        { result: reason, projects: [], threads: [] },
      );
    }
});

test("A missing media project blocks only the thread that would share it", async () => {
  const companion = online({ projects: [films] });
  const shared = await start({}, { companion });
  assert.equal(shared.result, "project-missing");
  assert.deepEqual(shared.threads, []);
  const isolated = await start({ newProject: { name: "Teaser" } }, { companion });
  assert.equal(isolated.threads[0].projectId, "new-1");
});

test("A retry reuses the media project that a failed attempt created", async () => {
  const onCreate = rejects(new Error("Set up a provider."));
  const first = await start({ newProject: { name: " Teaser " } }, { onCreate });
  assert.equal(first.result, "Set up a provider.");
  assert.equal(first.made.name, "Teaser");

  const newProject = { name: "Teaser", created: first.made };
  const companion = online({ projects: [launch, first.made] });
  const retry = await start({ newProject }, { companion });
  assert.deepEqual(retry.projects, []);
  assert.equal(retry.threads[0].projectId, first.made.id);

  const renamed = await start({ newProject: { ...newProject, name: "Trailer" } }, { companion });
  assert.equal(renamed.projects[0].name, "Trailer");
  const removed = await start({ newProject });
  assert.equal(removed.projects[0].name, "Teaser");
});
