#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  runInfo,
  runInstall,
  runList,
  runRegistry,
  runReset,
  runRollback,
  runStatus,
  runUpdate,
  runUse,
} from "../src/commands.mjs";
import { resolvePaths } from "../src/paths.mjs";
import { runInit, runPublish } from "../src/publish.mjs";

const HELP = `t3extensions (alias: t3ext) - Decentralized custom frontends for T3 Code

Usage:
  npx t3extensions install <@owner/name | https://.../t3frontend.json | listing-link> [--t3-version <ver>] [--sha256 <hex>]
  npx t3extensions use <@owner/name | manifest-url | archive-url | local-dir> [--t3-version <ver>] [--sha256 <hex>]
  npx t3extensions update [--t3-version <ver>] [--check] [--force] [--json]
  npx t3extensions rollback [--json]
  npx t3extensions registry <list | add @ns https://.../{name}.json | remove @ns> [--json]
  npx t3extensions init <dist-dir | archive> --title <title> --summary <text> --t3-version <ver> --screenshot <webp|jpg|url> [--out t3/name.json] [--dry-run]
  npx t3extensions publish <dist-dir | archive> --title <title> --summary <text> --t3-version <ver> --screenshot <webp|jpg|url> [--dry-run]
  npx t3extensions list [--json]
  npx t3extensions search <query> [--json]
  npx t3extensions info <@owner/name | manifest-url | listing-link> [--json]
  npx t3extensions path
  npx t3extensions status [--json]
  npx t3extensions reset

Environment:
  T3EXT_HOME            Override local storage directory (default: ~/.t3-extensions)
  T3EXT_REGISTRIES_URL  Override namespace map URL (default: https://t3extensions.com/r/registries.json)
  T3EXT_REGISTRY_URL    Override directory index URL (default: https://t3extensions.com/registry.json)
`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h", default: false },
      json: { type: "boolean", default: false },
      sha256: { type: "string" },
      check: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      title: { type: "string" },
      name: { type: "string" },
      summary: { type: "string" },
      description: { type: "string" },
      repo: { type: "string" },
      "t3-version": { type: "string" },
      tags: { type: "string" },
      screenshot: { type: "string", multiple: true },
      github: { type: "string" },
      "author-name": { type: "string" },
      twitter: { type: "string" },
      url: { type: "string" },
      "namespace-url": { type: "string" },
      out: { type: "string" },
      branch: { type: "string" },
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
    case "list":
      await runList({ json: values.json });
      return;
    case "search":
      await runList({ query: rest.join(" "), json: values.json });
      return;
    case "install":
      await runInstall({ target: rest[0], sha256: values.sha256, t3Version: values["t3-version"] });
      return;
    case "info":
      if (!rest[0]) throw new Error("Usage: t3ext info <@owner/name | manifest-url>");
      await runInfo({ target: rest[0], json: values.json });
      return;
    case "use":
      await runUse({ target: rest[0], sha256: values.sha256, t3Version: values["t3-version"] });
      return;
    case "update":
      await runUpdate({
        check: values.check,
        force: values.force,
        t3Version: values["t3-version"],
        json: values.json,
      });
      return;
    case "rollback":
      runRollback({ json: values.json });
      return;
    case "registry":
      runRegistry({ action: rest[0], namespace: rest[1], template: rest[2], json: values.json });
      return;
    case "init":
    case "publish": {
      const fn = command === "init" ? runInit : runPublish;
      await fn({
        target: rest[0],
        title: values.title ?? values.name,
        name: values.name && values.title ? values.name : undefined,
        summary: values.summary,
        description: values.description,
        repo: values.repo,
        t3Version: values["t3-version"],
        tags: values.tags,
        screenshots: values.screenshot ?? [],
        github: values.github,
        authorName: values["author-name"],
        twitter: values.twitter,
        releaseUrl: values.url,
        namespaceUrl: values["namespace-url"],
        outFile: values.out,
        branch: values.branch,
        releaseTag: values.tag,
        dryRun: values["dry-run"],
      });
      return;
    }
    case "status":
      runStatus({ json: values.json });
      return;
    case "path":
      console.log(resolvePaths().activeDir);
      return;
    case "reset":
      runReset({});
      return;
    default:
      throw new Error(`Unknown command "${command}". Run "t3ext --help" for usage.`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
