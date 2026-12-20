#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  runAdd,
  runInfo,
  runList,
  runRemove,
  runReset,
  runServe,
  runStatus,
  runUse,
} from "../src/commands.mjs";
import { resolvePaths } from "../src/paths.mjs";

const HELP = `t3ext - Custom frontends and composable extensions for T3 Code

Usage:
  t3ext list [--kind frontend|extension] [--json]
  t3ext search <query> [--kind frontend|extension] [--json]
  t3ext info <owner/name> [--json]
  t3ext use <owner/name | https-archive-url | local-dir> [--sha256 <hex>]
  t3ext add <owner/name | https-t3ext-url | local-t3ext> [--sha256 <hex>]
  t3ext remove <extension-id>
  t3ext serve [--port 5733]
  t3ext status [--json]
  t3ext path
  t3ext reset

Environment:
  T3EXT_HOME          Override local storage directory (default: ~/.t3-extensions)
  T3EXT_REGISTRY_URL  Override registry URL (default: https://t3extensions.com/registry.json)
`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h", default: false },
      json: { type: "boolean", default: false },
      kind: { type: "string" },
      sha256: { type: "string" },
      port: { type: "string" },
    },
  });

  const [command, ...rest] = positionals;
  if (values.help || !command || command === "help") {
    console.log(HELP);
    return;
  }

  switch (command) {
    case "list":
      await runList({ kind: values.kind, json: values.json });
      return;
    case "search":
      await runList({ kind: values.kind, query: rest.join(" "), json: values.json });
      return;
    case "info":
      if (!rest[0]) throw new Error("Usage: t3ext info <owner/name>");
      await runInfo({ slug: rest[0], json: values.json });
      return;
    case "use":
      await runUse({ target: rest[0], sha256: values.sha256 });
      return;
    case "add":
      await runAdd({ target: rest[0], sha256: values.sha256 });
      return;
    case "remove":
      runRemove({ id: rest[0] });
      return;
    case "status":
      runStatus({ json: values.json });
      return;
    case "path":
      console.log(resolvePaths().activeDir);
      return;
    case "reset":
      runReset({});
      return;
    case "serve": {
      const port = values.port ? Number(values.port) : 5733;
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid port: ${values.port}`);
      }
      const { server } = await runServe({ port });
      const stop = () => server.close(() => process.exit(0));
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      return;
    }
    default:
      throw new Error(`Unknown command "${command}". Run "t3ext --help" for usage.`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
