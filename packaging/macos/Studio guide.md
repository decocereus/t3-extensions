# Studio for T3 Code Nightly

Studio adds a video editor with one picture track and independent soundtracks beside the desktop thread. It does not modify the installed app or Dex Editor.

## Start

1. Open **Start Studio.command** in Finder. It starts the local media service in the background and at login for this macOS user. Close the Terminal window after the ready message. It includes Node 26 and FFmpeg 9 for Apple Silicon Macs on macOS 26. On older systems the launcher checks for a recent local FFmpeg and FFprobe.
2. In T3 Code Nightly, use **View → Use Custom Frontend** and choose the build folder printed by the launcher. Select the folder called **Frontend** beside the launcher. Review the trust prompt. This build has the same access as T3 Code.
3. Choose **Tools → Studio** in the sidebar and create a thread. Pick a new media project for a separate timeline or select an existing project to continue editing it. Reopen the thread from the sidebar. To bring Studio into an existing chat, choose **⋯ → Open with tool** in the thread header. Use **Import media** or drop a video, still image, or audio file onto the editor. Imports on an empty timeline start a sequence. Click a media item to append it. Choose **After shot** to place new clips after the selected shot. Hide the media sidebar for a larger preview.
4. Click the timeline to seek, drag the selected clip's edges to trim or set In and Out in source seconds. Use the scissors to split. The chevrons move a clip. Use the numbered shot picker to jump to any shot. Zoom in for finer control. The white trace shows audio amplitude scaled by clip volume. Thumbnails sample the middle of each shot. Preview mute affects playback only. The volume slider also affects export.
5. **Ask agent** pauses the preview and attaches a JPEG. In an existing thread, wait for **Shared with agent** before sending an editing request. In a new chat, the first message can include the frame and a shot description. Send that message, then choose **Ask agent** again to share the cut. Use **Undo** in the open editor to reverse an edit.
6. **Export** writes a new MP4 in the project's exports folder. Watch progress or cancel the render in the panel. You can keep editing while Studio exports a snapshot of the cut. Only one export runs at a time. Keep the service running until it finishes.

Close the editor with its X. Open **Stop Studio.command** to stop the service and turn off login startup. Do this before moving the library folder. Start Studio.command turns it back on. The T3 frontend still works with the service stopped. Choose **View → Restore Bundled Frontend** to switch back.

## Desktop updates

Use the normal T3 **Update** button. Save drafts and finish active media jobs before confirming the restart. Frontend updates are host-only: they package only the T3 integration patch and host UI, independent of which extensions you have installed or enabled. Enrolled Macs download a signed host build for that exact T3 release and host code. Macs without the private feed build the host locally using Git and Vite+ (`vp`), which requires network access and several GB of temporary disk space. After restart, Tools activates the verified frontend only for the expected desktop version.

If preparation fails, cancel or continue with the T3 update alone. If the versions differ, choose **Tools → Repair Tools → Prepare update**, then **Apply and reload** after saving your work. Reloading can clear undo history and unsaved state in every T3 window.

If Tools can't open, switch to the bundled frontend and use **Update Tools.command**. Choose the same Frontend folder again after it finishes. **Roll Back Tools.command** restores the previous custom host build when available. Updating or rolling back the frontend leaves your installed extensions, extension approvals, and project files in place. Rollback leaves T3 at its installed version, so the bundled UI may be safer after a breaking change. Companion and host code changes still require updating this package folder.

## Extensions

Open **Tools → Extensions** to install, enable, reload, disable, or uninstall tools while T3 and the companion are running. The manager stays available even when no extension views are enabled. Changing extensions never rebuilds or restarts T3 or alters the `Frontend` host build. You can also manage extensions from Terminal with `./runtime/node scripts/ext.mjs` (for example `list`, `install`, `enable`, `disable`, `reload`, `uninstall`, `approve-mcp`, and `revoke-mcp`).

Built-in tools (`Studio` and `Clips`) ship under `plugins/`. `plugins.json` seeds the initial enabled set on first run. After that, the companion saves your choices, approvals and installed packages in its extension store, `~/Library/Application Support/T3 Extensions/extensions` by default. `T3_EXTENSIONS_STORE` or `--store` points it elsewhere. Built-in tools can be disabled and re-enabled, never removed from the package. Installed `.t3ext` packages from the signed catalog require a valid signature; unsigned local packages install disabled and show their provenance. An approved installed package can override a built-in, and uninstalling it reveals the disabled built-in again.

Web-only extensions run inside an opaque-origin sandboxed frame (`sandbox="allow-scripts"`) and request host capabilities through the SDK. Native extensions such as Studio and Clips run in separate supervised Node worker processes with your macOS account's access to local files and processes. Installing a native extension never enables it automatically: enabling requires explicit native approval tied to the exact package digest (SHA-256). Process isolation contains crashes so one extension cannot bring down the companion or other tools, and the supervisor restarts a crashed worker with bounded backoff, though it does not confine native code from your account. Only enable native extensions you trust.

Active exports, clip jobs, in-flight uploads, and unresolved paid generation jobs block disabling, reloading, or uninstalling an extension (`--drain` waits for active work to finish instead of cancelling paid work). Disabling or uninstalling an extension revokes its open view sessions and scene shares immediately, while keeping all project files, timelines, media, clips, exports, and receipts on disk.

## Keyboard controls

Focus the timeline first. Space toggles playback, L plays, K pauses. Left and Right step by 1/30 second. Home and End jump to the ends of the cut. S splits at the playhead. I and O set the source in and out points. Delete removes the active shot. Use Command-Z to undo, Shift-Command-Z to redo, or Control instead of Command on other keyboards.

## Project files

Click the project name at the top of Studio. Type a new name and click **Create**, or choose a project from the list. The current T3 thread remembers that choice on this device. A tool thread also carries its tool and project to your other devices (see below). New threads in a named T3 workspace can open its last selected Studio project. Threads can work on the same project but have independent playheads. Changing projects clears the panel’s undo history and revokes any active scene shares from that view.

The folder you start Studio with is your library. Its original timeline stays in place. A new project gets its own folder under `Projects/<id>` with `project.json`, `timeline.json`, `assets.json`, and separate media and exports. The project picker shows the location. Imports copy the original and create smaller previews. To move or back up a project, keep the complete folder together. Studio does not write media to T3's chat database. Media, timelines and exports never sync across machines.

## Layout and editing

Drag Studio’s left divider to change the space for chat. Drag the divider between Media and the viewer to resize the bin. Double-click either divider to collapse that panel. Use **Open Studio** in a Studio thread or **⋯ → Open with tool** in a regular chat to reopen it or use the sidebar icon to show Media. The three T3 buttons at the far right still control thread details, the terminal drawer, and the right panel.

**Source In** and **Source Out** are positions in the original file measured in seconds. The clip uses the interval between them. The volume slider affects only that clip. The speaker in the viewer mutes monitoring. Stills (JPEG, PNG, WebP) start at five seconds. The out point can extend up to 30 seconds. Import an audio file (including WAV, MP3 or M4A), then select it in Media to place it at the playhead. Click the music note to manage up to 16 soundtrack clips. At is the timeline offset. In and Out are source times. Gain is a percentage. Soundtracks stay fixed in time when you rearrange shots. Audio stops at the end of the picture.

Export creates an H.264 MP4 with a unique filename. Set 720p or 1080p, 23.976/24/25/30/60 fps, quality and optional AAC audio. The picture preview and frame-step shortcuts retain their 30 fps time base. The rate you choose applies to that export. **Generate** stays visible, even with generation disabled. Enable it only if you want to use a Sume account.

The cut is stored in `timeline.json` and updated through Studio or its approved MCP tools. The media catalog is `assets.json`. A cut has a ratio of `16:9`, `9:16` or `1:1` and an ordered array of up to 200 clips. Each clip has an asset ID, start and end seconds in the source, and volume from 0 to 1. The minimum length is 0.04 seconds. Invalid edits pause saving. **Restore last valid cut** copies damaged JSON aside before restoring the last validated timeline. The service stores the last validated cut in `last-good.json`. Manual saves check the current revision. Undo retains up to 200 steps and lasts until the panel closes. Preview may pause briefly when switching sources. Exports fit the originals into the selected aspect ratio with black padding.

## Working with T3 agents

Opening Studio in a chat shares nothing with the agent. Messages can mention which tool is linked and whether its project is available. Click the tool's name above the composer to leave that out.

Position the playhead and click **Ask agent**. Check the shot, time and status above the composer. Click it for details. Add your request and send when ready. For example, try "Describe this shot, mute just this clip, then seek to its start." Sending is your approval. The message shares the attached JPEG with the selected provider. When the status says **Shared with agent**, it also lets the agent view and edit this cut without asking again. Moving the playhead leaves the shared shot pinned. Editing the timeline by hand ends the share. Click **Ask agent** again to share the new cut.

**Chat** shows or hides the conversation. In a dedicated tool thread, the **×** in Studio's header expands chat and pauses playback. You can reopen Studio from the chat header. To remove Studio from the conversation, choose **Remove tool from thread** in the header menu. This keeps your media and messages.

Keep the thread open while the agent works. A share belongs to one editor session and lasts at most an hour. A project change, a reload or a companion restart can end it sooner. Click **×** on the chip to stop access. Removing access cannot take back a frame that was already sent.

### When your agent runs on another machine

Use the editor on the Mac with your media. Run this release of the companion and approve Studio's agent tools on both machines. Register Studio in the T3 project where the agent runs. On a Linux host, use the absolute path to Node as the MCP command and the absolute path to `host/mcp.mjs` as its argument. Check the following settings for the agent's environment.

- **Preview tunnel** turned on. In T3 Settings, open **Sharing & access**, choose the agent's environment, and check **Preview tunnel**. If the setting is missing, that T3 does not support it. If it shows **Managed by**, its organization controls it.
- T3 access that allows reading files and operating terminals. Tools reads the companion's address file there, and port forwarding needs the terminal permission. **Sharing & access → Permissions** lists what your access allows.

The same connection carries a tool thread's tool and project to your other devices. The media library stays where you opened it. After you share a shot, the agent can request frames and timeline information, and exports are saved on the editor's Mac.

If the agent only sees the image, click the chip above the composer. It names the problem, such as Preview tunnel or a companion that needs updating. Check Studio's MCP approval on each machine, reconnect the environment if needed, and use **Ask agent** again. If an edit was interrupted, check the timeline before repeating it.

### Enable agent tools

MCP access requires a separate approval from enabling Studio. Open **Tools → Extensions** and approve MCP for Studio (or run `./runtime/node scripts/ext.mjs approve-mcp studio`). MCP approval binds to Studio's exact package digest (SHA-256), so review and re-approve it if Studio is updated or replaced. Revoking MCP approval immediately blocks both tool listing and tool calls.

To connect T3's project MCP integration, add a stdio MCP server named `studio` through T3's MCP settings for the project. Use the full path to **Studio MCP.command** inside the extracted Studio folder as the command, with no arguments. **Studio MCP.command** launches the host-owned MCP server (`host/mcp.mjs`) for Studio using this folder's `Frontend/studio-connect.json`. The launcher is for T3 to call—do not double-click it. It discovers the running companion locally and needs no provider key. A provider session that started before registration or MCP approval may need a new session to discover the tools. Without MCP the agent still gets the attached frame. The eight direct tools below require MCP approval and registration.

- `studio_scene` gives the selected shot, source bounds, current frame time and neighboring cuts.
- `studio_frame` returns a frame at the shared position or a specified timeline second.
- `studio_timeline` lists the full sequence, asset IDs and timing.
- `studio_batch` applies up to 400 split, duplicate, move, remove, adjust or replace operations as a single edit. Shot numbers start at one and refer to the list after preceding operations. Replace takes the whole asset. Invalid operations reject the entire batch.
- `studio_undo` reverses the most recent change made by that scene share if the revision is still current.
- `studio_edit` adjusts source in, out or volume on that shot, with Undo in the open panel.
- `studio_transport` queues play, pause or seek for the panel that shared the scene. The panel normally checks every 800 ms and checks more often while handling commands. Queued commands expire after 30 seconds.
- `studio_export` saves a new MP4 of the entire cut or an optional range in timeline seconds, from inclusive to exclusive. No MCP tool submits a paid generation.

The local media folder remains shared across threads. The random scene reference scopes MCP tool calls to that shared project and view, and the host allows only Studio's declared tools. It does not change the filesystem access of local agents.

## Clips

Select **Clips** in the same Tools panel. Drop a local video or paste a direct HTTPS media link. Choose the start in seconds, length per clip and count. Click **Make clips**. The results appear in the current project’s Clips folder and survive a restart. Click **Add to Studio media** to copy a result to that project’s media bin. This leaves the existing timeline untouched.

## Optional generation

In Studio settings, enable **Video generation** and choose the model. This uses the local Sume CLI account. The app never asks for the API key. Run `sume auth login` if needed. Choose **Generate**, describe the shot, then select duration, resolution and shape. Seedance and Kling support start and end images. Wan accepts a start image. Veo uses text.

**Check price** sends the prompt and any chosen images to Sume for an estimate. A separate **Generate** click authorizes one job up to the quoted amount. Studio shows submission, generation and preview preparation above both tabs. The timer measures elapsed time since submission. Studio shows a completion notice, and **Show in Media** scrolls to the finished video. Keep the companion running if you close the panel. Reopening it restores the latest job from disk. Disabling generation leaves submitted jobs running. If a download fails, **Resume job** waits on the original ID. **Cancel if queued** asks Sume to cancel. Sume may refuse if rendering has started. If a submission lost its receipt, **Retry same request** reuses its key and price cap while the quote is valid. After expiry, check `sume jobs list` first. Archiving preserves a local receipt and lets you start another request. It does not cancel the original job. The project stores generation prompts, model settings and quoted prices locally in `job.json` and completed, cancelled or archived receipts. Keep these files private. Reference images remain under the project's frames folder. The connection file in the build folder is private to the running service. Never publish the running build directory.

## This local test package

This is a private test build for your own Macs. The FFmpeg executables and their dependent libraries are locally signed. This package is not notarized. Keep the folder intact and writable. Avoid sharing an extracted folder after you start Studio, because it can contain a local session file.

The Node runtime is 26.15.0. Media tools are FFmpeg 9.0.2. License files are under licenses and Frontend/third-party-licenses.json. Studio uses the local Sume CLI only for optional generation. No sign-ins or keys are supplied.

Built-in extensions live under `plugins/` (`plugins/studio` and `plugins/clips`), and installed extensions live in `~/Library/Application Support/T3 Extensions/extensions`. The shared companion, worker supervisor, host MCP server, and host UI live under `host`. The integration patch in `integration/t3.patch` targets the `pingdotgg/t3code` release and commit in `integration/upstream.json`. To run the offline checks from Terminal in this folder on macOS 26, run `PATH="$PWD/runtime:$PATH" ./runtime/node --test plugins/studio/server/studio.test.mjs`.
