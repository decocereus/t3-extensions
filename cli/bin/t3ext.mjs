#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  runAdd,
  runDown,
  runInfo,
  runInstall,
  runList,
  runRemove,
  runReset,
  runRollback,
  runServe,
  runStatus,
  runUp,
  runUpdate,
  runUse,
} from "../src/commands.mjs";
import { runPublish } from "../src/publish.mjs";
import { resolvePaths } from "../src/paths.mjs";

const HELP = `t3extensions (alias: t3ext) - Custom frontends and composable extensions for T3 Code

Usage:
  npx t3extensions up [--port 5733] [--auto-update] [--json]
  npx t3extensions down
  npx t3extensions install <listing-link | owner/name> [--sha256 <hex>]
  npx t3extensions update [--check] [--force] [--json]
  npx t3extensions rollback [--json]
  npx t3extensions publish <dist-dir | archive> --name <name> --summary <text> --t3-version <ver> --screenshot <webp|jpg|url> [--dry-run]
  npx t3extensions list [--kind frontend|extension] [--json]
  npx t3extensions search <query> [--kind frontend|extension] [--json]
  npx t3extensions info <listing-link | owner/name> [--json]
  npx t3extensions use <owner/name | https-archive-url | local-dir> [--sha256 <hex>]
  npx t3extensions add <owner/name | https-t3ext-url | local-t3ext> [--sha256 <hex>]
  npx t3extensions remove <extension-id>
  npx t3extensions serve [--port 5733] [--auto-update]
  npx t3extensions status [--json]
  npx t3extensions path
  npx t3extensions reset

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
      check: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      "auto-update": { type: "boolean", default: false },
      "check-interval": { type: "string" },
      name: { type: "string" },
      slug: { type: "string" },
      summary: { type: "string" },
      description: { type: "string" },
      repo: { type: "string" },
      "t3-version": { type: "string" },
      tags: { type: "string" },
      screenshot: { type: "string", multiple: true },
      github: { type: "string" },
      "author-name": { type: "string" },
      twitter: { type: "string" },
      trust: { type: "string" },
      permissions: { type: "string" },
      url: { type: "string" },
      tag: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });

  const [command, ...rest] = positionals;
  if (values.help || !command || command === "help") {
    console.log(HELP);
    return;
  }

  switch (command) {
    case "up": {
      const port = values.port ? Number(values.port) : 5733;
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid port: ${values.port}`);
      }
      const checkIntervalMs = values["check-interval"]
        ? Number(values["check-interval"]) * 60 * 1000
        : undefined;
      await runUp({
        port,
        autoUpdate: values["auto-update"],
        checkIntervalMs,
        json: values.json,
      });
      return;
    }
    case "down":
      runDown({});
      return;
    case "update":
      await runUpdate({ check: values.check, force: values.force, json: values.json });
      return;
    case "rollback":
      runRollback({ json: values.json });
      return;
    case "publish":
      await runPublish({
        target: rest[0],
        kind: values.kind ?? "frontend",
        trust: values.trust,
        name: values.name,
        slug: values.slug,
        summary: values.summary,
        description: values.description,
        repo: values.repo,
        t3Version: values["t3-version"],
        tags: values.tags,
        screenshots: values.screenshot ?? [],
        github: values.github,
        authorName: values["author-name"],
        twitter: values.twitter,
        permissions: values.permissions,
        releaseUrl: values.url,
        releaseTag: values.tag,
        dryRun: values["dry-run"],
      });
      return;
    case "list":
      await runList({ kind: values.kind, json: values.json });
      return;
    case "search":
      await runList({ kind: values.kind, query: rest.join(" "), json: values.json });
      return;
    case "install":
      await runInstall({ target: rest[0], sha256: values.sha256 });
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
      const checkIntervalMs = values["check-interval"]
        ? Number(values["check-interval"]) * 60 * 1000
        : undefined;
      const { server } = await runServe({
        port,
        autoUpdate: values["auto-update"],
        checkIntervalMs,
      });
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
