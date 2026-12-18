# Building a Tools extension

Start with a web-only view if your tool needs a panel, project identity and preferences. Add a native worker when you need local files, processes or a background job. A native extension runs with the permissions of the user who enabled it.

## Try a notes panel

Run these commands from the T3 Extensions directory. Choose a new folder for the sample so your extension stays separate from the host checkout.

1. Run `npm run ext -- init ../notes --id publisher.notes` to create a web-only notes panel.
2. Run `npm run ext -- dev ../notes`. Open **Tools** and select **Notes**. Type a note, switch projects, then switch back to check that the first project kept its note.
3. Edit the sample's `web/dist/` files. The development command installs a new version when the files change. Press Control-C to stop watching. For native projects, `--allow-native` authorizes each changed version to run until the watcher stops.
4. Run `npm run ext -- pack ../notes --out ../notes.t3ext` and then `npm run ext -- install ../notes.t3ext`. Review the package and run `npm run ext -- enable publisher.notes` to switch to the release version.
5. Run `npm run ext -- uninstall publisher.notes` to remove the sample.

When an update is ready, the current version can stay enabled while you review the new one. To roll back, install your saved copy of the earlier package and enable that version. Recheck its permissions and grant MCP access separately if needed.

## Package layout

Put `plugin.json` at the package root. Use [the manifest schema](../packages/sdk/plugin.schema.json) to check your editor's suggestions. [Clips](../plugins/clips/plugin.json) is a native example with one view and a command to open it. [Studio](../plugins/studio/plugin.json) also receives media and contributes MCP tools.

Choose a stable, lowercase ID such as `publisher.notes`. Use that ID as the prefix for views and commands. Choose a new version whenever the package bytes change. The host uses the ID to find saved state and the package digest to check approvals.

| Content                       | Location      | When to include it                                      |
| ----------------------------- | ------------- | ------------------------------------------------------- |
| Manifest                      | `plugin.json` | Every extension                                         |
| HTML entry and browser assets | `web/dist/`   | A view opens in Tools                                   |
| Node entry and runtime files  | `server/`     | A native worker handles local operations                |
| Shared runtime code           | `shared/`     | The server needs modules also used by the browser build |

Bundle dependencies before packing. The companion never runs an install script. Use relative URLs and external scripts so the browser can load the view under the host's content security policy. Keep project files, credentials and source maps out of the package.

## Opening a view

Tools creates a session for one extension version, view and project. The iframe has an opaque origin. It receives a one-time nonce in the URL fragment and returns a message port during the handshake. The host checks the sending frame and nonce before sending project metadata, storage, theme and a scoped media URL through that port.

Use the [SDK](../packages/sdk/) to make requests. Keep the session URL in memory. Opening another project or disabling the extension invalidates it. Store preferences through the SDK because browser storage is unavailable in the frame. The host keeps those preferences separate for each extension, library and project.

Use JSON requests for small operations. For uploads, request a single-use URL and send the file directly. Use media URLs for playback so the browser can seek with byte ranges. To share a frame, send the JPEG and brief to the composer and let the user review the draft.

## Running native code

The companion starts a separate Node process for each active native extension. The worker opens project instances on demand. Keep instance state within the project and write durable changes to the project folder. A worker can crash or restart while no view is open.

Use the worker's handoff callback to deliver a saved file to another tool in the same project. For example, Clips hands off a completed MP4 and Studio makes its own copy. Closing the view releases its live scene references. MCP access requires a separate approval, even for an enabled native extension.

Record a provider receipt before polling a paid job. On restart, resume a known job by its ID. If submission may have succeeded without a receipt, ask the user to check the provider before retrying. Keep the extension busy while outstanding work would make an update unsafe.

## Testing a release

Use a temporary library and a separate store selected with `T3_EXTENSIONS_STORE`. Run the companion and CLI against the same store. Install the package, check the permissions, then enable it. Open a second project to check isolation. Disable the extension while a view is open and confirm its old media URLs stop working. Uninstall it and check that the project's saved files remain.

For the built-in editors, `npm run extensions:build` creates both standalone bundles. `npm test` runs local fixtures. `npm run check` also checks the integration with the pinned T3 release. A cold build needs network access. See [private releases](releases.md) for the signed catalog.

For an Electron smoke test, build the editors and run `node scripts/smoke-electron.mjs --electron /path/to/Electron.app` with stock Electron matching the desktop release. The test starts a temporary companion, generates sample videos and loads both editors through the host bridge. It checks playback, seeking, handoff, timeline edits and a frame attachment. It uses a test page in place of the surrounding T3 UI.

Before distributing a desktop build, open a disposable library in T3 and check the remaining steps. Use **Tools → Extensions** to install a package and review its permissions. Open a clip, drag the playhead past the edge of the timeline and listen for audio after seeking. Use **Ask agent** and confirm the draft contains the expected frame and text without sending it. Close the view and verify that the old scene reference no longer works.
