import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as turn, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { run } from "../scripts/ext.mjs";
import { extension, temporary, writeFiles } from "./fixtures.mjs";

function setup(t) {
  const dir = temporary(t);
  const storeDir = join(dir, "store");
  const lines = [];
  const options = { print: (line) => lines.push(line), env: {} };
  async function cli(...args) {
    lines.length = 0;
    await run(["--store", storeDir, ...args], options);
    return lines.join("\n");
  }
  const list = async () => JSON.parse(await cli("list", "--json"));
  const find = async (id) => (await list()).find((item) => item.id === id);
  return { dir, storeDir, lines, options, cli, find };
}

test("Create, pack, install, enable and remove an extension without a companion", async (t) => {
  const f = setup(t);
  const source = join(f.dir, "acme.notes");
  await f.cli("init", source, "--native");
  assert.equal(existsSync(f.storeDir), false);
  await assert.rejects(f.cli("init", source), /empty/);
  const { open } = await import(join(source, "server/index.mjs"));
  const project = open({ project: { path: source } });
  assert.deepEqual(await project.executeCommand({ command: "acme.notes.count" }), { files: 3 });

  const file = join(f.dir, "notes.t3ext");
  writeFileSync(file + ".sig.json", "stale");
  assert.match(await f.cli("pack", source, "--out", file), /Packed acme\.notes 0\.1\.0/);
  assert.equal(existsSync(file + ".sig.json"), false);
  const output = await f.cli("install", file);
  assert.match(output, /unsigned, native/);
  assert.match(output, /Permissions: storage, project\.read/);
  assert.match(output, /--allow-native/);
  await assert.rejects(f.cli("enable", "acme.notes"), /--allow-native/);
  await f.cli("enable", "acme.notes", "--allow-native");
  assert.equal((await f.find("acme.notes")).enabled, true);
  assert.match(await f.cli("list"), /enabled\s+acme\.notes\s+0\.1\.0\s+native\s+unsigned/);
  for (const command of ["acme.notes.count", "acme.notes.open"])
    await assert.rejects(f.cli("run", command), /Start the companion/);
  await assert.rejects(f.cli("approve-mcp", "acme.notes"), /no MCP tools/);

  // A saved job record blocks changes until a companion can resolve it.
  const jobs = writeFiles(join(f.storeDir, "jobs/acme.notes/lib"), {
    "default.json": [{ projectId: "default", key: "a", blocksLifecycle: true }],
  });
  await assert.rejects(f.cli("disable", "acme.notes"), { code: "EXTENSION_BUSY" });
  writeFileSync(join(jobs, "default.json"), "[]");
  await f.cli("disable", "acme.notes");
  await f.cli("uninstall", "acme.notes");
  assert.equal(await f.find("acme.notes"), undefined);
});

test("The web starter is a valid package with no inline script", async (t) => {
  const f = setup(t);
  const source = join(f.dir, "My panel");
  await assert.rejects(f.cli("init", source), /Invalid extension ID/);
  assert.equal(existsSync(source), false);
  await f.cli("init", source, "--id", "panel", "--name", "Say <hi>");
  const page = readFileSync(join(source, "web/dist/index.html"), "utf8");
  assert.ok(!page.includes("<hi>") && !/<script>|<style>/.test(page));
  await f.cli("install", source);
  await f.cli("enable", "panel");
  assert.equal((await f.find("panel")).trust, "web");
});

test("The web starter saves on input and deduplicated change without stale status or flooding", async (t) => {
  const f = setup(t);
  const source = join(f.dir, "notes");
  await f.cli("init", source, "--id", "notes");
  const app = readFileSync(join(source, "web/dist/app.js"), "utf8");

  const listeners = new Map();
  const note = {
    value: "",
    addEventListener(type, fn) {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
  };
  const dispatch = (type) => {
    for (const fn of listeners.get(type) ?? []) fn();
  };
  const project = { textContent: "" };
  const status = { textContent: "" };
  const readyPosts = [];
  const sent = [];
  function TestMessageChannel() {
    const channel = new MessageChannel();
    t.after(() => {
      channel.port1.close();
      channel.port2.close();
    });
    const post = channel.port1.postMessage.bind(channel.port1);
    channel.port1.postMessage = (message, ...rest) => {
      sent.push(structuredClone(message));
      return post(message, ...rest);
    };
    return channel;
  }
  runInNewContext(app, {
    URLSearchParams,
    MessageChannel: TestMessageChannel,
    location: { hash: "#nonce=n1" },
    setTimeout: () => assert.fail("Starter should not debounce first input with a timer"),
    parent: { postMessage: (...args) => readyPosts.push(args) },
    document: {
      documentElement: { style: { colorScheme: "", setProperty() {} } },
      querySelector(selector) {
        if (selector === "#note") return note;
        if (selector === "#status") return status;
        if (selector === "#project") return project;
        return null;
      },
    },
  });

  const [ready, , [host]] = readyPosts[0];
  assert.deepEqual({ ...ready }, { type: "ready", protocol: 2, nonce: "n1" });
  const received = [];
  host.on("message", (msg) => received.push(msg));

  const until = async (check) => {
    for (let i = 0; i < 200; i++) {
      if (check()) return;
      await turn();
    }
    assert.fail("Timed out waiting for starter state");
  };

  host.postMessage({
    type: "init",
    project: { id: "default", name: "Demo" },
    storage: { note: "initial" },
    theme: { mode: "dark", variables: { "--background": "#000" } },
  });
  await until(() => note.value === "initial" && project.textContent === "Demo");

  // Unchanged value on change is deduplicated.
  dispatch("change");
  await turn();
  assert.equal(sent.length, 0);

  // Setting a note via change alone persists and deduplicates repeated change events.
  note.value = "via change";
  dispatch("change");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].params, { key: "note", value: "via change" });
  assert.notEqual(status.textContent, "Saved");
  await until(() => received.length === 1);
  host.postMessage({ jsonrpc: "2.0", id: received[0].id, result: null });
  await until(() => status.textContent === "Saved");
  dispatch("change");
  await turn();
  assert.equal(sent.length, 1);

  // First input posts immediately without timers and clears stale "Saved" status.
  note.value = "k1";
  dispatch("input");
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].params, { key: "note", value: "k1" });
  assert.notEqual(status.textContent, "Saved");

  // Fast typing past the 32-call limit coalesces while the first write is in flight,
  // and a following change event does not duplicate the pending write.
  for (let i = 2; i <= 50; i++) {
    note.value = "k" + i;
    dispatch("input");
  }
  dispatch("change");
  await until(() => received.length === 2);
  assert.equal(sent.length, 2);

  // Resolving the stale "k1" write must not claim "Saved"; it sends the latest value next in order.
  host.postMessage({ jsonrpc: "2.0", id: received[1].id, result: null });
  await until(() => received.length === 3);
  assert.notEqual(status.textContent, "Saved");
  assert.deepEqual(received[2].params, { key: "note", value: "k50" });
  assert.equal(sent.length, 3);

  host.postMessage({ jsonrpc: "2.0", id: received[2].id, result: null });
  await until(() => status.textContent === "Saved");
  dispatch("change");
  await turn();
  assert.equal(sent.length, 3);

  // Clearing sends null; an error shows without claiming Saved, and a newer edit supersedes a stale failure.
  note.value = "";
  dispatch("input");
  await until(() => received.length === 4);
  assert.deepEqual(received[3].params, { key: "note", value: null });
  host.postMessage({
    jsonrpc: "2.0",
    id: received[3].id,
    error: { code: -32000, message: "Disk full" },
  });
  await until(() => status.textContent === "Disk full");

  note.value = "bad";
  dispatch("input");
  await until(() => received.length === 5);
  note.value = "good";
  dispatch("input");
  host.postMessage({
    jsonrpc: "2.0",
    id: received[4].id,
    error: { code: -32000, message: "Transient" },
  });
  await until(() => received.length === 6);
  assert.deepEqual(received[5].params, { key: "note", value: "good" });
  assert.notEqual(status.textContent, "Saved");
  host.postMessage({ jsonrpc: "2.0", id: received[5].id, result: null });
  await until(() => status.textContent === "Saved");
});

test("Reject unknown commands, options and arguments", async (t) => {
  const f = setup(t);
  for (const args of [
    ["frobnicate"],
    ["toString"],
    ["enable"],
    ["list", "studio"],
    ["disable", "studio", "--allow-native"],
    ["install", "x", "--unknown"],
    ["install", join(f.dir, "missing.t3ext")],
    ["pack", f.dir],
    ["run", "studio.open", "--args", "{"],
    ["disable", "missing"],
  ])
    await assert.rejects(f.cli(...args), undefined, args.join(" "));
  assert.match(await f.cli("--help"), /Usage/);
});

test("Development versions replace each other and never start native code unasked", async (t) => {
  const f = setup(t);
  const source = extension(join(f.dir, "scratch"), "scratch");
  assert.match(await f.cli("dev", source, "--once"), /stay disabled[\s\S]*Installed scratch/);
  const first = await f.find("scratch");
  assert.match(first.version, /^1\.0\.0-dev\.h[0-9a-f]{12}$/);
  assert.equal(first.enabled, false);
  assert.equal(JSON.parse(readFileSync(join(source, "plugin.json"), "utf8")).version, "1.0.0");
  await f.cli("dev", source, "--once", "--allow-native");
  assert.equal((await f.find("scratch")).enabled, true);

  // Watch a directory, survive an invalid build, then pick up the next change.
  const controller = new AbortController();
  const lines = [];
  const until = async (pattern) => {
    for (let i = 0; i < 400; i++) {
      if (pattern.test(lines.join("\n"))) return;
      await delay(25);
    }
    assert.fail(`${pattern} did not appear:\n${lines.join("\n")}`);
  };
  const watching = run(["--store", f.storeDir, "dev", source, "--allow-native"], {
    ...f.options,
    print: (line) => lines.push(line),
    signal: controller.signal,
  });
  try {
    await until(/Running scratch/);
    await delay(300);
    writeFiles(source, { "plugin.json": "{" });
    await until(/not valid JSON/);
    lines.length = 0;
    extension(source, "scratch", { name: "Renamed" });
    await until(/Running scratch/);
  } finally {
    controller.abort();
    await watching;
  }
  const last = await f.find("scratch");
  assert.deepEqual([last.name, last.enabled], ["Renamed", true]);
  assert.notEqual(last.version, first.version);
  assert.deepEqual(readdirSync(join(f.storeDir, "installed/scratch")), [last.version]);
});

test("Use a running companion, and never write behind one that does not answer", async (t) => {
  const f = setup(t);
  const secret = "a".repeat(64);
  const requests = [];
  const item = {
    id: "notes",
    aliases: ["old"],
    version: "1.0.0",
    digest: "d".repeat(64),
    candidate: { version: "1.1.0", digest: "e".repeat(64) },
  };
  let protocol = 2;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const path = req.url.replace(`/${secret}/`, "");
    requests.push([req.method, path, body && JSON.parse(body)]);
    const reply = (data, status = 200) => res.writeHead(status).end(JSON.stringify(data));
    if (path === "capabilities") return reply({ protocol });
    if (path === "extensions") return reply({ extensions: [item] });
    if (path === "commands/execute") return reply({ result: { view: "notes.main" } });
    if (path.endsWith("/disable")) return reply({ error: "Busy", code: "EXTENSION_BUSY" }, 409);
    reply(item);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/${secret}/`;
  writeFiles(f.storeDir, { "connection.json": { url }, "owner.json": { pid: process.pid } });
  await f.cli("enable", "old", "--allow-native");
  assert.deepEqual(requests.at(-1), [
    "POST",
    "extensions/notes/enable",
    { digest: "e".repeat(64), allowNative: true },
  ]);
  await assert.rejects(f.cli("disable", "notes", "--drain"), {
    message: "Busy",
    code: "EXTENSION_BUSY",
  });
  assert.deepEqual(requests.at(-1)[2], { drain: true });
  await f.cli("uninstall", "notes", "--drain");
  assert.deepEqual(requests.at(-1).slice(0, 2), ["DELETE", "extensions/notes?drain=1"]);
  assert.match(await f.cli("run", "notes.open", "--args", '{"a":1}'), /notes\.main/);
  assert.deepEqual(requests.at(-1)[2], {
    command: "notes.open",
    projectId: "default",
    args: { a: 1 },
  });
  assert.deepEqual(readdirSync(f.storeDir).sort(), ["connection.json", "owner.json"]);

  protocol = 3;
  await assert.rejects(f.cli("disable", "notes"), { status: 426 });
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await assert.rejects(f.cli("disable", "notes"), (error) => {
    assert.ok(!error.message.includes(secret));
    return error.code === "STORE_OWNED";
  });
  assert.equal(existsSync(join(f.storeDir, "state.json")), false);
  // A process that has exited no longer owns the store.
  writeFiles(f.storeDir, { "owner.json": { pid: 2 ** 22 + 12345 } });
  await f.cli("disable", "notes");
  assert.equal((await f.find("notes")).enabled, false);
});

test("The CLI file runs on its own", async () => {
  const { execFileSync } = await import("node:child_process");
  const script = fileURLToPath(new URL("../scripts/ext.mjs", import.meta.url));
  assert.match(execFileSync(process.execPath, [script, "help"], { encoding: "utf8" }), /Usage/);
});
