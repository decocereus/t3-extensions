import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { catalogConfig, listCatalog } from "../host/catalog.mjs";
import { createLifecycle } from "../host/lifecycle.mjs";
import { packExtension, signExtension, treeDigest } from "../host/package.mjs";
import { ExtensionError, readManifest } from "../host/registry.mjs";
import { createStore, defaultStoreDir, isAlive } from "../host/store.mjs";
import { initExtension } from "./ext-init.mjs";

const usage = `Usage: npm run ext -- [--store PATH] COMMAND

  list [--json]                        Show extensions and their state
  catalog [--json]                     Show extensions in the signed catalog
  init DIR [--id ID] [--name NAME] [--native]
                                       Create a starter extension
  dev DIR [--allow-native] [--once]    Install DIR again after each change
  pack DIR --out FILE [--sign-key FILE]
  install FILE|DIR|ID@VERSION          Install without enabling
  enable ID [--allow-native]           Enable the installed version
  disable ID [--drain]
  reload ID [--drain]
  uninstall ID [--drain]
  approve-mcp ID                       Let agents use this version's tools
  revoke-mcp ID
  run COMMAND [--project ID] [--args JSON]

--drain waits up to 30 seconds for current work. It never cancels a job.`;

// Positional arguments and options accepted by each command.
const commands = {
  list: [0, ["json"]],
  catalog: [0, ["json"]],
  init: [1, ["id", "name", "native"]],
  dev: [1, ["allow-native", "once"]],
  pack: [1, ["out", "sign-key"]],
  install: [1, []],
  enable: [1, ["allow-native"]],
  disable: [1, ["drain"]],
  reload: [1, ["drain"]],
  uninstall: [1, ["drain"]],
  "approve-mcp": [1, []],
  "revoke-mcp": [1, []],
  run: [1, ["project", "args"]],
};

function remote(url) {
  async function request(method, path, body) {
    let response;
    try {
      response = await fetch(url + path, {
        method,
        ...(body && {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
        redirect: "error",
        signal: AbortSignal.timeout(300_000),
      });
    } catch {
      // The original error may name the control URL.
      throw new ExtensionError("The companion did not answer.", "WORKER_UNAVAILABLE", 503);
    }
    const data = await response.json().catch(() => null);
    if (!response.ok)
      throw new ExtensionError(
        data?.error ?? `The companion returned ${response.status}.`,
        data?.code,
        response.status,
      );
    return data;
  }
  const item = (id) => "extensions/" + encodeURIComponent(id);
  return {
    online: true,
    list: async () => (await request("GET", "extensions")).extensions,
    catalog: async () => (await request("GET", "catalog")).extensions,
    install: (body) => request("POST", "extensions/install", body),
    enable: ({ id, ...body }) => request("POST", item(id) + "/enable", body),
    disable: ({ id, drain }) => request("POST", item(id) + "/disable", { drain }),
    reload: ({ id, drain }) => request("POST", item(id) + "/reload", { drain }),
    uninstall: ({ id, drain }) => request("DELETE", item(id) + (drain ? "?drain=1" : "")),
    approveMcp: ({ id, ...body }) => request("POST", item(id) + "/mcp", body),
    execute: async (body) => (await request("POST", "commands/execute", body)).result,
  };
}

// Without a companion there are no workers. Saved job records still block changes.
function local(storeDir, readOnly) {
  const store = createStore({ storeDir, readOnly });
  const offline = async () => {
    throw new ExtensionError("Start the companion to run commands.", "OFFLINE", 503);
  };
  const runtime = {
    activate: async () => {},
    busy: async () => false,
    pendingJobs: async (id) => store.readJobs(id),
    drain: async () => ({ busy: false }),
    stop: async () => {},
    revokeSessions: () => {},
    status: () => "idle",
    execute: offline,
  };
  return {
    online: false,
    ...createLifecycle({ store, runtime }),
    // A command that only opens a view needs the companion too.
    execute: offline,
    catalog: () => listCatalog(),
    problems: store.problems,
  };
}

function saved(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new ExtensionError("Unreadable companion file: " + file);
  }
}
async function connect(storeDir, readOnly = false) {
  const url = saved(join(storeDir, "connection.json"))?.url;
  if (url !== undefined) {
    if (!/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{64}\/$/.test(url))
      throw new ExtensionError("The companion connection file is invalid.");
    const response = await fetch(url + "capabilities", {
      redirect: "error",
      signal: AbortSignal.timeout(4000),
    }).catch(() => null);
    const data = response?.ok ? await response.json().catch(() => null) : null;
    await (response?.bodyUsed ? null : response?.body?.cancel());
    if (data?.protocol === 2) return remote(url);
    if (data)
      throw new ExtensionError(
        "The running companion uses another protocol. Restart it first.",
        "INCOMPATIBLE_PROTOCOL",
        426,
      );
  }
  const pid = saved(join(storeDir, "owner.json"))?.pid;
  if (!readOnly && isAlive(pid))
    throw new ExtensionError(
      `Another companion (process ${pid}) uses this store but did not answer. Stop it first.`,
      "STORE_OWNED",
      409,
    );
  return local(storeDir, readOnly);
}

async function locate(client, value) {
  const found = (await client.list()).find(
    (item) => item.id === value || item.aliases.includes(value),
  );
  if (!found)
    throw new ExtensionError(`The extension "${value}" is not installed.`, "NOT_FOUND", 404);
  return found;
}

function replace(file, data) {
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, data, { flag: "wx" });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

// Installed versions are immutable, so each change becomes its own development version.
function developmentVersion(dir) {
  const { version } = readManifest(dir);
  const [base] = version.split("+");
  return `${base}${base.includes("-") ? "." : "-"}dev.h${treeDigest(dir).slice(0, 12)}`;
}

async function dev(dir, { storeDir, allowNative, once, print, signal }) {
  const first = readManifest(dir);
  if (first.trust === "native")
    print(
      allowNative
        ? `Every change in ${dir} will run with your account's access until you stop this command.`
        : `${first.name} is native. Changes install but stay disabled. Use --allow-native to run them.`,
    );
  let last;
  let reported;
  const report = (message) => {
    if (message !== reported) print(message);
    reported = message;
  };
  async function update() {
    const { id, trust } = readManifest(dir);
    if (id !== first.id) throw new ExtensionError("Restart dev after changing the extension ID.");
    const version = developmentVersion(dir);
    if (version === last) return;
    const temp = mkdtempSync(join(tmpdir(), "t3-ext-dev-"));
    try {
      const path = join(temp, "package.t3ext");
      writeFileSync(path, await packExtension(dir, { version }));
      const client = await connect(storeDir);
      const { digest, enabled } = await client.install({ source: "package", path });
      const runs = trust === "web" || allowNative;
      if (runs && !enabled)
        await client.enable({ id, digest, ...(trust === "native" && { allowNative: true }) });
      last = version;
      report(
        `${runs ? "Running" : "Installed"} ${id} ${version}` +
          (client.online ? "" : ". Start the companion to open it."),
      );
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  if (once) return update();

  let wake = Promise.withResolvers();
  const watcher = watch(dir, { recursive: true }, () => wake.resolve());
  let failure;
  watcher.on("error", (error) => {
    failure = error;
    wake.resolve();
  });
  const stop = () => wake.resolve();
  signal?.addEventListener("abort", stop, { once: true });
  print("Watching " + dir + ". Press Control-C to stop.");
  try {
    while (!signal?.aborted) {
      if (failure) throw failure;
      wake = Promise.withResolvers();
      let retry = false;
      try {
        await update();
      } catch (error) {
        retry = ["EXTENSION_BUSY", "STORE_BUSY"].includes(error.code);
        report(`${error.message}\n${retry ? "Trying again." : "Waiting for a change."}`);
      }
      await (retry ? Promise.race([wake.promise, delay(2000)]) : wake.promise);
      // Let a build finish writing its files.
      if (!signal?.aborted) await delay(250);
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    watcher.close();
  }
  print(
    `Stopped. The last version stays installed. Remove it with: npm run ext -- uninstall ${first.id}`,
  );
}

const table = (rows) => {
  const widths = rows[0].map((_, index) => Math.max(...rows.map((row) => row[index].length)));
  return rows
    .map((row) =>
      row
        .map((cell, index) => cell.padEnd(widths[index]))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
};

export async function run(argv, { print = console.log, env = process.env, signal } = {}) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      store: { type: "string" },
      help: { type: "boolean", short: "h" },
      json: { type: "boolean" },
      id: { type: "string" },
      name: { type: "string" },
      native: { type: "boolean" },
      once: { type: "boolean" },
      out: { type: "string" },
      "sign-key": { type: "string" },
      "allow-native": { type: "boolean" },
      drain: { type: "boolean" },
      project: { type: "string" },
      args: { type: "string" },
    },
  });
  const [action = "help", value, ...extra] = positionals;
  if (values.help || action === "help") return print(usage);
  const shape = Object.hasOwn(commands, action) ? commands[action] : null;
  if (!shape) throw new ExtensionError(`Unknown command "${action}".\n\n${usage}`);
  if (extra.length || (value !== undefined) !== Boolean(shape[0]))
    throw new ExtensionError(`Check the arguments for "${action}".\n\n${usage}`);
  for (const option of Object.keys(values))
    if (option !== "store" && !shape[1].includes(option))
      throw new ExtensionError(`"${action}" does not use --${option}.`);
  if (values.store === "") throw new ExtensionError("--store needs a path.");
  const storeDir = values.store ? resolve(values.store) : defaultStoreDir(env);
  const drain = values.drain === true;

  if (action === "init") {
    const dir = resolve(value);
    const { id, name, native } = values;
    const manifest = initExtension(dir, { id, name, native });
    return print(
      `Created ${manifest.name} in ${dir}\nRun it with: npm run ext -- dev ${JSON.stringify(dir)}` +
        (native ? " --allow-native" : ""),
    );
  }
  if (action === "pack") {
    if (!values.out) throw new ExtensionError("Choose an output with --out FILE.");
    const dir = resolve(value);
    const out = resolve(values.out);
    const archive = await packExtension(dir);
    const manifest = readManifest(dir);
    const signature =
      values["sign-key"] &&
      signExtension(archive, manifest, readFileSync(resolve(values["sign-key"]), "utf8"));
    replace(out, archive);
    if (signature) replace(out + ".sig.json", JSON.stringify(signature, null, 2) + "\n");
    // A signature for an earlier package would make this one fail to install.
    else rmSync(out + ".sig.json", { force: true });
    return print(
      `Packed ${manifest.id} ${manifest.version} to ${out}${signature ? " with a signature" : ""}`,
    );
  }
  if (action === "dev") {
    const dir = realpathSync(resolve(value));
    const allowNative = values["allow-native"] === true;
    return dev(dir, { storeDir, allowNative, once: values.once, print, signal });
  }

  const client = await connect(storeDir, ["list", "catalog"].includes(action));
  if (action === "list") {
    const items = await client.list();
    if (values.json) return print(JSON.stringify(items, null, 2));
    if (!items.length) print("No extensions are installed.");
    else
      print(
        table(
          items.map((item) => [
            item.enabled ? "enabled" : "disabled",
            item.id,
            item.version,
            item.trust,
            item.provenance ?? item.source,
            item.status,
            item.mcpApproved ? "mcp" : "",
          ]),
        ),
      );
    for (const item of items) {
      if (item.error) print(`${item.id}: ${item.error}`);
      if (item.candidate)
        print(`${item.id}: ${item.candidate.version} is installed. Enable it to switch.`);
    }
    for (const [id, problem] of Object.entries(client.problems?.() ?? {}))
      print(`${id}: ${problem}`);
    return;
  }
  if (action === "catalog") {
    const items = await client.catalog();
    if (values.json) return print(JSON.stringify(items, null, 2));
    if (items.length)
      return print(table(items.map(({ id, version, trust, name }) => [id, version, trust, name])));
    return print(
      catalogConfig()
        ? "The catalog is empty."
        : "This Mac is not enrolled in the release feed. Install a package file instead.",
    );
  }
  if (action === "install") {
    const path = resolve(value);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    const [, id, version] = /^([a-z][a-z0-9.-]*)@([^/]+)$/.exec(value) ?? [];
    if (!stat && !id)
      throw new ExtensionError(`No package or directory at ${path}.`, "MISSING_FILE", 404);
    const item = await client.install(
      stat
        ? { source: stat.isDirectory() ? "directory" : "package", path }
        : { source: "catalog", id, version },
    );
    print(
      `Installed ${item.id} ${item.version} (${item.provenance ?? item.source}, ${item.trust})\nSHA-256 ${item.digest}`,
    );
    if (item.enabled) return print("This version is already enabled.");
    if (item.permissions.length) print("Permissions: " + item.permissions.join(", "));
    const flag = item.trust === "native" && !item.nativeApproved ? " --allow-native" : "";
    if (flag) print("Native code runs with your account's access. Enable it only if you trust it.");
    return print(`Enable it with: npm run ext -- enable ${item.id}${flag}`);
  }
  if (action === "run") {
    let args = {};
    try {
      if (values.args !== undefined) args = JSON.parse(values.args);
    } catch {
      throw new ExtensionError("--args must be valid JSON.");
    }
    const projectId = values.project ?? "default";
    const result = await client.execute({ command: value, projectId, args });
    return print(JSON.stringify(result, null, 2));
  }

  const item = await locate(client, value);
  const { id } = item;
  if (action === "enable") {
    const digest = item.candidate?.digest ?? item.digest;
    const allowNative = values["allow-native"] === true;
    const next = await client
      .enable({ id, digest, ...(allowNative && { allowNative }) })
      .catch((error) => {
        if (error.code !== "NATIVE_APPROVAL_REQUIRED") throw error;
        throw new ExtensionError(
          `${error.message}\nTo approve it: npm run ext -- enable ${id} --allow-native`,
          error.code,
          error.status,
        );
      });
    return print(`Enabled ${next.id} ${next.version}`);
  }
  if (action === "uninstall") {
    await client.uninstall({ id, drain });
    return print(`Uninstalled ${id}. Project files were kept.`);
  }
  if (action === "approve-mcp" || action === "revoke-mcp") {
    const approved = action === "approve-mcp";
    await client.approveMcp({ id, approved, digest: item.digest });
    return print(`${approved ? "Approved" : "Revoked"} MCP access for ${id} ${item.version}`);
  }
  await client[action]({ id, drain });
  print(`${action === "disable" ? "Disabled" : "Reloaded"} ${id}`);
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const controller = new AbortController();
  for (const event of ["SIGINT", "SIGTERM"]) {
    process.once(event, () => {
      controller.abort();
      // Other commands finish or fail on their own. Only dev waits for this signal.
      if (!process.argv.includes("dev")) process.exit(130);
    });
  }
  try {
    await run(process.argv.slice(2), { signal: controller.signal });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
