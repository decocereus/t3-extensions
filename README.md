# T3 Extensions

Open **Tools** in the T3 Code desktop sidebar to start a tool thread or return to a recent one. **Extensions** opens the manager, where you can install or disable tools while T3 is running. Both entries remain available even when no tools are enabled.

| Tool                     | What it does                                                                                        | What it writes                                                        |
| ------------------------ | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| [Studio](plugins/studio) | Edit a timeline, mix audio, generate media with an approved quote, or ask a T3 agent to edit a shot | Project timeline, media catalog, previews, local receipts and exports |
| [Clips](plugins/clips)   | Cut consecutive segments from a local file or direct HTTPS media URL                                | MP4s and clip metadata in a separate folder for each run              |

Clips can send an MP4 to Studio’s media bin in the same project. The transfer stays on disk. The user decides whether to add it to the timeline.

[Explore the architecture](docs/architecture.html) in a browser. The diagrams work offline.

## Connect on macOS

Open **T3 Extensions** from Applications or Spotlight. On a new Mac, choose **Install and start**. The app installs its bundled tools under your home directory and starts two login items. You can close the window after setup. An existing managed installation keeps its projects and approvals.

1. Choose **Copy frontend URL**. The address is `http://t3extensions.localhost:5733`.
2. Save drafts in T3 Code Nightly. Choose **View → Use Custom Frontend…**, paste the address and choose **Trust and Use**.
3. If T3 asks about the server identity, compare the fingerprint with the one in T3 Extensions. Cancel if they differ. A trusted frontend can run commands with your permissions.
4. Open **Tools** in the sidebar to start a thread. Use **Extensions** to review individual updates.

**Check for updates** checks the configured private feed. The app can prepare a compatible release and restart the companion after you confirm. The installer contains no feed credentials. A new Mac needs separate [feed enrollment](docs/releases.md).

If the frontend stops responding, choose **View → Restore Bundled Frontend** in T3. Open **T3 Extensions → Recovery** and restart the frontend. If another program needs port 5733, use **Copy folder path** and paste it into the same T3 dialog.

The URL works on this Mac only. The frontend service listens on IPv4 and IPv6 loopback. It signs T3's watch handshake and asset responses with a per-user key. It serves files from the managed frontend manifest and checks the local socket owner before returning the companion address. Keep the private key and connection files on this device.

### Build the setup app

On Apple Silicon with macOS 26 and the Swift toolchain, run `./script/build_and_run.sh`. Its input is an existing verified package under `~/Applications/T3 Studio/Studio`. Set `T3_SETUP_PACKAGE` to use a different clean release package with its own frontend, companion receipt, runtime and licenses. The build includes only the two manifests' file lists, the pin, runtime and licenses. Use `--build-only` for a bundle under `dist/`, or `--install --verify` to install in `~/Applications` and check that it launches.

The default signature is ad hoc for local testing. Public distribution requires a signed and notarized build. The setup app and frontend login item update when you install a new setup app and open it. The companion updater manages the editor package separately.

## Start from source

Use Node 26, Git, Vite+ 1.9.0 (`vp`), FFmpeg 9 with libx264, and FFprobe. The default T3 release tag and exact commit are in [upstream.json](integration/upstream.json).

```sh
git clone https://github.com/decocereus/t3-extensions.git
cd t3-extensions
npm run check
npm start -- "$HOME/T3 Projects"
```

The first check downloads the pinned T3 source and dependencies. It runs the offline tests, typechecks the integrated web app, lints the changed T3 files and builds the frontend. For later builds use `npm run build`. To run just the offline tests use `npm test`.

In T3 Code choose **View → Use Custom Frontend**, select the generated `Frontend` directory, and review the trust prompt. The companion runs on loopback until you press Control-C. For background operation on macOS, stop the foreground process, then use `node host/background.mjs start "$HOME/T3 Projects"`. Use `node host/background.mjs stop` to stop it and disable login startup. **View → Restore Bundled Frontend** returns T3 to its original UI.

Only run one companion per build and one writer per library. Avoid sharing the same writable project with a separate installation. Use a copy of an existing Studio library to try a development build. Never publish the running Frontend folder, which contains a private connection file.

## Get Tools updates

Tools checks the private release feed when the companion starts and every six hours. It reads only signed metadata and downloads nothing by itself. When a newer release exists for your exact T3 version, **Update Tools** appears beside **Extensions**, even if T3 itself has not changed.

1. Choose **Prepare update**. Tools downloads the companion and its matching frontend, checks their signatures and hashes, and starts the new companion once on an empty library. You can keep working.
2. Save your work and choose **Install and restart**. The companion stops, switches both halves and starts again. T3 then reloads the window.

The update waits for imports, exports and unfinished paid jobs. Your projects, installed extensions, settings and approvals stay in place. If the release changed Studio, its agent tools need a new approval, because an approval covers one exact version. If the new companion cannot start three times, the previous release comes back by itself. To go back later, use **Roll Back Tools.command** or `npm run upstream -- rollback`.

Studio, Clips and other catalog extensions also update on their own. The same button shows **1 update** when one is available. Open **Extensions**, choose **Update**, and review the version before it runs.

A source checkout never replaces its own files. Pull the latest commit and build instead. A package from before this feature has no `companion-release.json`, so install a newer package by hand once.

## Follow desktop updates

Use T3’s usual **Update** button, including **Update Everything**, or install from Settings. Save drafts and finish media jobs before confirming the restart. On a Mac enrolled in the private release feed, Tools downloads and verifies a signed frontend for that exact T3 release. If the release also needs newer companion code, Tools updates both together after T3 restarts. Customers using the feed do not need Git or Vite+. Without an enrolled feed, Tools builds locally, which can take several minutes and several GB of temporary space. At startup the companion checks the running and installed versions and the prepared build before switching.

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

A missing release tag, incompatible patch, failed check or changed build stops the update. Keep customizations in the host, integration patch or plugin sources. Direct edits inside Frontend are detected and left alone. For an older build without a manifest, stop the companion, keep the whole old installation as a backup and build in a new directory. Reopen the same project folder. Backups under `.updates/` exclude the private connection. Rollback restores the last custom frontend and its pin. After a Tools release it also restores the companion and the built-in tools that came with it. The desktop app, settings and projects stay in place.

## Start a tool thread

Choose **Tools** in the sidebar, then select a tool and name the thread. The T3 project determines where the conversation lives. The media project determines which files the tool opens. Choose a new media project for an independent cut. Two threads connected to the same media project share its files and timeline.

The thread appears in the normal T3 sidebar. Creating it does not send a prompt or start an agent. Choose **Chat** to work beside the editor. Drag the divider to resize the panes. In a small window, chat and the editor take turns.

In a tool thread, **×** expands the chat. Reopen the editor from the chat header. While you stay in that thread, hiding the editor pauses playback and keeps your place. To turn the thread back into a regular chat, choose **Remove tool from thread** in the header menu. Your messages and media stay intact.

To attach a tool to an existing conversation, choose **⋯ → Open with tool** in the thread header, choose the tool and media project, then click the pin labelled **Make this a tool thread**. Skip the pin to use the tool temporarily.

### Work across machines

The media stays on the Mac running the editor. The agent runs in the T3 environment that hosts the thread. Before sharing a shot across machines, check these settings.

- Run this release of the companion on both machines. Tools looks for the agent's companion in the default store at `~/Library/Application Support/T3 Extensions/extensions`, including on Linux. For a Linux agent, follow **Start from source** on that machine and keep the companion running. Only the desktop client needs to select the custom frontend.
- In T3 Settings, open **Sharing & access**, choose the agent's environment, and turn on **Preview tunnel**. If the setting is missing, that T3 version does not support it. If it shows **Managed by**, its organization controls it.
- Check **Sharing & access → Permissions** for access to read files and operate terminals. Tools reads the companion's address file there, and T3's port forwarding needs the terminal permission.

With that in place, the link between a tool thread, its tool and its media project follows the thread. The agent's machine stores the link and each device keeps a copy. Only the link syncs. Media, timelines, exports and panel sizes stay on the device that has them, and another device opens the project only if its own library has it.

For agent editing, approve Studio's MCP tools on both machines and register Studio in the agent's T3 project. Opening Studio beside a chat shares nothing. Use **Ask agent** on the Mac with the media to share one shot. The chip above the composer shows the shot and whether the agent can edit it. A JPEG alone lets the agent see that frame. Editing needs a live connection to the original editor, so keep the thread open while the agent works. See the [Studio guide](packaging/macos/Studio%20guide.md) for setup and recovery.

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

The T3 workspace and thread remember the active project on this device. A tool thread's tool and project also follow the thread to other devices, as described above. Project contents stay in the folder. Switching tools unmounts the previous view, and switching projects resets it. Either way Studio's undo history and shared shots end. Saved work stays on disk. To move a project, keep the entire folder together.

For agent editing, approve MCP for Studio in **Tools → Extensions**. In T3's project MCP settings, register the absolute Node executable with the absolute path to `host/mcp.mjs` as its argument. Review the approval again when the package changes. See the [Studio guide](packaging/macos/Studio%20guide.md) for the eight tools and generation controls. Sume is optional. No credentials are bundled.

Studio now saves panel width, model and generation settings per project. Choose those settings again after upgrading. For generation, sign in with the local Sume CLI. The worker does not inherit a shell-only `SUME_API_KEY`.

## Try Clips

Paste a direct public HTTPS video URL or drop a local video. Choose a start time, a length of 1–60 seconds and a count of 1–6. A short final clip ends at the source boundary. The 512 MiB source limit applies to links and uploads. The temporary input is removed after processing. Results stay in the project even if the source link expires.

This first version uses timed cuts. It does not select highlights automatically or resolve YouTube pages, streaming playlists, private-network URLs or sites that require a login. Only use footage you have permission to edit.

## Manage extensions

Open **Tools → Extensions**. Install a local package or choose an entry from the private catalog if your Mac is enrolled. Review the requested permissions before enabling it. A native extension runs only after you approve it, and agent tools need a separate MCP approval. Both approvals apply to the exact package, so an update asks again. You can disable every tool and still open the manager.

The companion keeps installed packages, enabled tools and approvals in its extension store, `~/Library/Application Support/T3 Extensions/extensions` by default. `--store` or `T3_EXTENSIONS_STORE` points it elsewhere. The command line uses the same store. Use `npm run ext -- list` to inspect it, `npm run ext -- disable clips` to hide Clips, and `npm run ext -- enable clips` to bring it back. Finish active jobs before changing or removing a tool. Removing an installed package leaves your projects intact.

If an interrupted generation blocks an update, open the library where it started and check the provider receipt. Resolve or archive it in Studio before retrying. Archiving a receipt does not cancel the provider job.

Only enable native extensions you trust. A native worker runs with your account's access to files and processes. A separate process lets the companion recover from a crash. Web-only extensions run inside a sandboxed frame and request access through the host. See [the extension guide](docs/plugins.md).

## Repository layout

The tag `studio-6106` preserves the Studio source that shipped before the shared host. The [T3 patch](integration/t3.patch) connects Tools and Extensions to T3's sidebar and thread views. The [host](host) owns project selection, the loopback connection and extension routing. [plugins.json](plugins.json) sets the initial selection of built-in tools. The companion remembers subsequent choices in its extension store. [Packaging](packaging/macos) contains launcher templates for the portable Mac build. The repository does not include user footage, local settings, packaged binaries or build output.

The custom frontend uses [T3 Code](https://github.com/pingdotgg/t3code) under [its MIT license](integration/T3-LICENSE). This is an independent project.
