# T3 Extensions

Open **Tools** in the T3 Code desktop sidebar to start a tool thread or return to a recent one. **Extensions** opens the manager, where you can install or disable tools while T3 is running. Both entries remain available even when no tools are enabled.

| Tool | What it does | What it writes |
| --- | --- | --- |
| [Studio](plugins/studio) | Edit a timeline, mix audio, generate media with an approved quote, or ask a T3 agent to edit a shot | Project timeline, media catalog, previews, local receipts and exports |
| [Clips](plugins/clips) | Cut consecutive segments from a local file or direct HTTPS media URL | MP4s and clip metadata in a separate folder for each run |

Clips can send an MP4 to Studio’s media bin in the same project. The transfer stays on disk. The user decides whether to add it to the timeline.

## Start from source

Use Node 26, Git, Vite+ (`vp`), FFmpeg 9 with libx264, and FFprobe. The default T3 release tag and exact commit are in [upstream.json](integration/upstream.json).

```sh
git clone https://github.com/decocereus/t3-extensions.git
cd t3-extensions
npm run check
npm start -- "$HOME/T3 Projects"
```

The first check downloads the pinned T3 source and dependencies. It runs the offline tests, typechecks the integrated web app, lints the changed T3 files and builds the frontend. For later builds use `npm run build`. To run just the offline tests use `npm test`.

In T3 Code choose **View → Use Custom Frontend**, select the generated `Frontend` directory, and review the trust prompt. The companion runs on loopback until you press Control-C. For background operation on macOS, stop the foreground process, then use `node host/background.mjs start "$HOME/T3 Projects"`. Use `node host/background.mjs stop` to stop it and disable login startup. **View → Restore Bundled Frontend** returns T3 to its original UI.

Only run one companion per build and one writer per library. Avoid sharing the same writable project with a separate installation. Use a copy of an existing Studio library to try a development build. Never publish the running Frontend folder, which contains a private connection file.

## Follow desktop updates

Use T3’s usual **Update** button, including **Update Everything**, or install from Settings. Save drafts and finish media jobs before confirming the restart. On a Mac enrolled in the private release feed, Tools downloads and verifies a signed frontend for that exact T3 release and host code. Customers using the feed do not need Git or Vite+. Without an enrolled feed, Tools builds locally, which can take several minutes and several GB of temporary space. At startup the companion checks the running and installed versions and the prepared build before switching.

[T3 loads custom frontends separately](https://t3.codes/docs/custom-frontends). If preparation fails, you can cancel or continue with the desktop update alone. If T3 installs a different release, or updates outside this flow, **Tools → Repair Tools** appears when versions differ. Choose **Prepare update**, then **Apply and reload**. Reloading can clear undo history in all windows.

On macOS the updater checks the running version against the app in `/Applications`. A portable install includes Node and media tools. Only source builds require Git and Vite+. If a desktop change prevents Tools from opening, use **View → Restore Bundled Frontend**, then **Update Tools.command**. Select the same Frontend folder after a successful build.

See [private releases](docs/releases.md) for CI, Cloudflare setup and access. A feed miss leaves the current frontend alone. To intentionally build a customized release from source, use `npm run upstream -- sync --source`.

From a source checkout you can also run these commands.

```sh
npm run upstream -- status
npm run upstream -- prepare
npm run upstream -- apply
# If needed, restore the last custom build and pin
npm run upstream -- rollback
```

`npm run upstream -- sync` prepares and applies in one step. To target another machine or choose between desktop channels, pass `--version <exact-version>` to sync, or to both prepare and apply. Only use a release you trust. A source build runs upstream code locally. Inspect the resulting `integration/upstream.json` diff before committing it.

A missing release tag, incompatible patch, failed check or changed build stops the update. Keep customizations in the host, integration patch or plugin sources. Direct edits inside Frontend are detected and left alone. For an older build without a manifest, stop the companion, keep the whole old installation as a backup and build in a new directory. Reopen the same project folder. Backups under `.updates/` exclude the private connection. Rollback restores only the custom frontend and its pin. The desktop app, settings, projects and enabled plugin sources stay in place.

## Start a tool thread

Choose **Tools** in the sidebar, then select a tool and name the thread. The T3 project determines where the conversation lives. The media project determines which files the tool opens. Choose a new media project for an independent cut. Two threads connected to the same media project share its files and timeline.

The thread appears in the normal T3 sidebar. Creating it does not send a prompt or start an agent. Open **Chat** to work alongside the editor. In Studio, **Ask agent** puts the frame and scene reference in the draft for you to review.

The tool and media project association stays on this device. Renaming the thread keeps its association. Removing a thread leaves the media project on disk. To use a tool alongside an existing conversation, open **Tools** in that thread's header.

## Projects are folders

The argument to `npm start` may be a normal directory, a Git checkout or an existing Studio library. A missing directory is created. Git is needed for building the software. Opening or creating a project never runs Git in the user's folder.

The root folder is available immediately as the default project. In **Tools**, open the folder menu and name a new project to create an independent directory. Existing Studio project IDs, timelines and media paths are preserved. A project can use several tools.

```text
My library/
  Projects/
    <id>/
      project.json          # stable ID, display name and schema version
      Clips/<run-id>/       # saved videos and clips.json
      timeline.json         # Studio cut
      assets.json           # Studio media index, after import
      media/                # local originals and previews
      exports/              # rendered files
```

The T3 workspace and thread remember the active project on this device. Each thread also remembers its last tool. Project contents stay in the folder. Switching tools unmounts the previous view, so Studio's in-memory undo stack and live scene references end. Saved work stays on disk. To move a project, keep the entire folder together.

For agent editing, approve MCP for Studio in **Tools → Extensions**. In T3's project MCP settings, register the absolute Node executable with the absolute path to `host/mcp.mjs` as its argument. Review the approval again when the package changes. See the [Studio guide](packaging/macos/Studio%20guide.md) for the eight tools and generation controls. Sume is optional. No credentials are bundled.

Studio now saves panel width, model and generation settings per project. Choose those settings again after upgrading. For generation, sign in with the local Sume CLI. The worker does not inherit a shell-only `SUME_API_KEY`.

## Try Clips

Paste a direct public HTTPS video URL or drop a local video. Choose a start time, a length of 1–60 seconds and a count of 1–6. A short final clip ends at the source boundary. The 512 MiB source limit applies to links and uploads. The temporary input is removed after processing. Results stay in the project even if the source link expires.

This first version uses timed cuts. It does not select highlights automatically or resolve YouTube pages, streaming playlists, private-network URLs or sites that require a login. Only use footage you have permission to edit.

## Manage extensions

Open **Tools → Extensions**. Install a local package or choose an entry from the private catalog if your Mac is enrolled. Review the requested permissions before enabling it. You can disable every tool and still open the manager.

The command line uses the same store. Use `npm run ext -- list` to inspect it, `npm run ext -- disable clips` to hide Clips, and `npm run ext -- enable clips` to bring it back. Finish active jobs before changing or removing a tool. Removing an installed package leaves your projects intact.

If an interrupted generation blocks an update, open the library where it started and check the provider receipt. Resolve or archive it in Studio before retrying. Archiving a receipt does not cancel the provider job.

Only enable native extensions you trust. A native worker runs with your account's access to files and processes. A separate process lets the companion recover from a crash. Web-only extensions run inside a sandboxed frame and request access through the host. See [the extension guide](docs/plugins.md).

## Repository layout

The tag `studio-6106` preserves the Studio source that shipped before the shared host. The [T3 patch](integration/t3.patch) connects Tools and Extensions to T3's sidebar and thread views. The [host](host) owns project selection, the loopback connection and extension routing. [plugins.json](plugins.json) sets the initial selection of built-in tools. The companion remembers subsequent choices in its extension store. [Packaging](packaging/macos) contains launcher templates for the portable Mac build. The repository does not include user footage, local settings, packaged binaries or build output.

The custom frontend uses [T3 Code](https://github.com/pingdotgg/t3code) under [its MIT license](integration/T3-LICENSE). This is an independent project.
