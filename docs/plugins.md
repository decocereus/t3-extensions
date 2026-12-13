# Plugin contract v1

A plugin is a trusted directory under `plugins/<id>/`. It can also live at the root of a separate Git repository. The installer checks out a pinned commit in a temporary directory, rejects symlinks and submodules, validates the manifest and moves the directory into place without overwriting an existing plugin. It does not install npm dependencies or run a plugin setup script.

## Required files

**plugin.json** declares the stable lowercase ID, display name, three-part version and API level.

```json
{"id":"notes","name":"Notes","version":"0.1.0","api":1}
```

**web/index.tsx** exports a default React component. The build generates lazy imports for enabled plugins. Import the host types from the T3 web alias.

```tsx
import type { ToolProps } from "~/extensions/host/Workspace";

export default function Notes({ current }: ToolProps) {
  return <div>{current.name}</div>;
}
```

The component receives the project `current`, scoped endpoint `url`, list of enabled IDs `available`, `openTool(id)`, `close()` and `brief(text, frame)` for the T3 draft. Call `call(url, "state")` from `~/extensions/host/api` for JSON. Never persist the endpoint. It contains the connection secret and changes on restart.

**server/index.mjs** exports a synchronous factory. Each project gets a separate instance on first use. The host calls the instance for requests at its own scoped URL.

```js
export function open({ project }) {
  return {
    async handle({ req, route, reply }) {
      if (req.method === "GET" && route === "state") {
        return reply({ title: project.name });
      }
      return reply({ error: "Unknown operation" }, 404);
    },
  };
}
```

The factory receives `project` with its ID, name and absolute directory. Use a dedicated subdirectory under `project.path` for new data. Validate file names and constrain paths to the project. Use a temporary file and rename for durable writes. The host never treats a URL parameter as a folder path.

- `handle` receives `req`, `res`, the remaining URL segments `route`, `id`, `file`, and helpers `read()` and `reply(value, status)`. The JSON reader is bounded. Stream large uploads with explicit size limits.
- Optional `busy()` and `stop()` coordinate background work. An optional module export `shouldResume(project)` requests startup for a project with unfinished work.
- Optional `receive(resource)` accepts an in-process handoff from another tool. The sender uses the factory's `deliver(targetId, resource)`. The host resolves the recipient inside the same project. Clips validates a saved output and hands its path to Studio, which imports a private copy.
- The compatibility flag `legacyRoutes` belongs to Studio. It keeps existing unprefixed requests and MCP clients working. Every plugin can be reached at its own scoped URL. Only one plugin may own legacy routes.

## Adding a tool

Add the three files, run `npm run plugins -- enable notes`, then `npm run check`. Test against a fresh folder with no Git metadata. Check save, reopen, project isolation, cancellation, and behavior when optional peers are disabled. Add a test file to the explicit test list in package.json if it belongs in the bundled suite. Disabled third-party tests are not automatically executed.

## Updating T3

Use [the desktop update flow](../README.md#follow-desktop-updates). The updater keeps the host and enabled plugin sources in place and regenerates their imports for each release. It only fetches exact release tags from the official T3 repository. If the patch stops applying, adapt `integration/t3.patch` against that release and repeat the checks. Keep changes out of the disposable checkout under `.build/`. Test the desktop UI and companion against a fresh project before distributing a new build.
