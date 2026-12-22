---
title: Installation
summary: Set up a custom frontend in T3 Code desktop with an agent or the CLI.
description: Install a T3 Code frontend from a manifest URL or registered name. Check the source, connect the active folder, and switch interfaces without a background server.
---

## Before you start

You'll need T3 Code desktop, Node.js 18 or newer, and npm. Ask the author for a manifest URL or a registered name such as `@owner/name`. The manifest is a JSON file that points to a downloadable build.

> **Only install frontends you trust.** A custom frontend replaces the entire interface. It can read your conversations, access connected environments, and run commands with your permissions.

## Install with an agent

Paste this prompt into your coding agent and include the author's link or short name. The agent will show you the source and tested T3 Code versions before asking for approval.

```text
Read https://t3extensions.com/setup.md and set up a custom T3 Code frontend for me.
```

Once the agent finishes, skip to [Connect T3 Code](#connect-t3-code).

## Install with the CLI

Use the author's HTTPS manifest URL in place of the example below. Run `info` first to check the repository, author, and tested versions.

```sh
npx t3extensions info https://example.com/t3/focus.json
```

If you trust the source and the build matches your version of T3 Code, install it with the same URL.

```sh
npx t3extensions install https://example.com/t3/focus.json
```

A registered name also works in both commands. Replace `@owner/name` with the name the author shared, or [build a command](/#install) using their link.

```sh
npx t3extensions install @owner/name
```

The CLI verifies the archive against the SHA-256 checksum in the manifest, backs up your current frontend, and writes the new files to the active folder.

## Connect T3 Code

You only need to select the folder once. Print its full path on your machine.

```sh
npx t3extensions path
```

1. Open **View → Use Custom Frontend** in T3 Code desktop.
2. Paste the path the command printed. The default is `~/.t3-extensions/active`.
3. Select **Trust and Use**.

T3 Code watches that folder. Installing another frontend, updating, or rolling back reloads the interface automatically. You can return to the built-in UI at any time with **View → Restore Bundled Frontend**.
