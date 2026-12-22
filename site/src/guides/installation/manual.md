## Before you start

You’ll need T3 Code desktop, Node.js 18 or newer, and npm. The commands below run with `npx`. If you installed the [CLI](https://www.npmjs.com/package/t3extensions) with `npm install -g t3extensions`, you can replace `npx t3extensions` with `t3ext`.

**Check the source before installing.** A frontend replaces the entire interface. It can read your conversations, access connected environments, and run commands with your permissions.

## Install with the CLI

Replace `@owner/name` with the registered name or listing link. Check the source and tested T3 Code versions first.

```sh
npx t3extensions info @owner/name
```

If you trust the source and the version matches, install the same frontend.

```sh
npx t3extensions install @owner/name
```

For an unlisted frontend, use the author’s HTTPS manifest URL in both commands. A manifest is a JSON file that points to the downloadable build.

```sh
npx t3extensions info https://example.com/t3/focus.json
```

After checking the source, [build an install command](#build-an-install-command) with the same link or replace the example URL below.

```sh
npx t3extensions install https://example.com/t3/focus.json
```

The CLI checks the archive’s SHA-256 checksum, backs up your current frontend, and writes the new files to the active folder.

### Find the folder

Run this once and use the full path it prints to [connect T3 Code](/docs#connect-t3-code). The default folder is `~/.t3-extensions/active`.

```sh
npx t3extensions path
```

### Build an install command

Use `npx t3extensions install` followed by a registered name or an HTTPS manifest URL. The [command builder](/docs#install) formats it for you.
