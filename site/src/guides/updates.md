---
title: Updates & recovery
headline: "Update or restore\na T3 Code frontend"
summary: Switch frontends, check for new builds, or restore the built-in interface.
description: Update a T3 Code frontend, roll back a change, or restore the built-in interface even if the app opens to a blank screen.
---

## Restore the built-in UI

If a custom frontend is blank or unresponsive, use the desktop app's **View → Restore Bundled Frontend** menu. T3 Code owns that menu, so you can use it even when the custom interface won't load.

This switches the interface without deleting your conversations or the files in the active folder.

## Check the current frontend

```sh
npx t3extensions status
```

Check the active folder, source manifest, and previous build. To switch, [install another frontend](/docs#install-with-the-cli). T3 Code reloads the same folder.

## Update a build

Check for a new build without replacing any files.

```sh
npx t3extensions update --check
```

The CLI reads the manifest it saved during installation. If it finds a new compatible build, run the update.

```sh
npx t3extensions update
```

If the CLI reports a version mismatch, check the author's tested versions before continuing. A local folder or a direct archive has no update manifest. Use `npx t3extensions use` with the new files instead.

## Roll back a change

```sh
npx t3extensions rollback
```

Rollback restores the previous custom frontend. The CLI keeps one backup, so running the command again swaps the two builds. If there's no backup, restore the built-in UI from the View menu.

## Remove the active files

First restore the bundled frontend. To delete the active folder and clear the CLI's active selection, run the following command.

```sh
npx t3extensions reset
```

Check the path with `npx t3extensions path` first if you changed `T3EXT_HOME`. Reset removes the contents of that active folder.
