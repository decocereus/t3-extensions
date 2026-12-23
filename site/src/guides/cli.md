---
title: CLI reference
headline: "CLI commands for\nT3 Code frontends"
summary: Run t3extensions with npx, or use the t3ext alias after installing the package.
description: Find commands, flags, and examples for installing, switching, updating, and publishing T3 Code frontends.
---

## Commands

Run each one as `npx t3extensions <command>`.

| Command | What it does |
| --- | --- |
| `list` | Prints every frontend in the public directory. |
| `search <query>` | Filters the directory by keyword. |
| `info <target>` | Shows the author, source and tested T3 Code versions. |
| `install <target>` | Verifies a frontend and copies it to the active folder. |
| `use <path or URL>` | Activates a local build or a direct archive. |
| `update` | Installs the latest build of the active frontend. |
| `rollback` | Restores the previous build. |
| `status` | Shows what's active and which T3 Code version was found. |
| `path` | Prints the folder to select in T3 Code. |
| `reset` | Deletes the active folder. |
| `registry` | Lists, adds or removes private namespaces. |
| `init <build>` | Packages a build, uploads a release and writes a manifest. |
| `publish <build>` | Does the same, then opens a namespace pull request. |

A `<target>` is a registered `@owner/name`, a listing link, or an HTTPS manifest URL.

## Find a frontend

```sh
npx t3extensions list
npx t3extensions search focus
```

`list` reads the [public directory](/registry.json). `search` filters it by keyword. Authors can share a manifest without listing it, so a frontend can still work by URL if it doesn't appear in search.

Use `info` to inspect a registered name, listing link, or HTTPS manifest URL. Replace `@owner/name` below with the author's reference.

```sh
npx t3extensions info @owner/name --json
```

## Install or switch

```sh
npx t3extensions install @owner/name
```

`install` accepts the same inputs as `info`. The CLI uses a build for your exact T3 Code version when one is available. Otherwise, it uses the default build. Check any compatibility warning before trusting the interface.

Every install and update from the web prints the source and a reminder that a frontend can read your chats and run commands. Press Ctrl+C to stop if you don't recognize the source.

Use `use` for a local build folder, a local archive, or an HTTPS archive URL. A build folder must contain `index.html`.

```sh
npx t3extensions use ./apps/web/dist
```

For a direct archive, supply `--sha256` followed by the expected 64-character digest from a trusted source. A direct archive has no manifest checksum to check automatically.

## Inspect and maintain

- `path` prints the folder to select in T3 Code.
- `status` shows the active frontend, previous build, detected T3 Code version, and local registry configuration.
- `update --check` checks the active manifest without writing files. `update` installs the new build. `--force` overrides the version check.
- `rollback` restores the previous custom build.
- `reset` deletes the active folder. Restore the bundled frontend first.

See [Updates & recovery](/docs/updates) for the full sequence.

## Manage registries

```sh
npx t3extensions registry list
```

`registry add` maps a namespace to a URL template. `registry remove` deletes the local mapping. See [Private registries](/docs/registries) for examples.

## Publish a build

`init` packages a build, uploads a GitHub Release, and writes a manifest. `publish` also opens a pull request for a namespace. Both commands require a build path, `--title`, `--summary`, `--t3-version`, and at least one `--screenshot`.

Use the [publishing guide](/docs/publishing) for a complete command and a dry run.

## Flags and environment

Use `--json` for machine-readable output with `list`, `search`, `info`, `status`, `update`, `rollback`, and `registry list`. Run `npx t3extensions --help` for usage.

- `T3EXT_HOME` sets the CLI storage directory. It defaults to `~/.t3-extensions`.
- `T3_VERSION` tells the CLI which T3 Code build to match when automatic detection is unavailable.
- `T3EXT_REGISTRIES_URL` replaces the [public namespace map](/r/registries.json).
- `T3EXT_REGISTRY_URL` replaces the [directory index](/registry.json).
