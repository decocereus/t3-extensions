# t3extensions

Community directory and zero-dependency CLI (`npx t3extensions`) for custom T3 Code frontends at [t3extensions.com](https://t3extensions.com).

The earlier plugin host, SDK, and Studio/Clips editors are archived on git tags `archive/plugin-host-v2` and `studio-6106`.

## Use a custom frontend

Requires Node.js 18+ and T3 Code desktop.

Tell your coding agent:

```text
Set up https://t3extensions.com/<owner>/<name>/llms.txt for me.
```

Or run the CLI directly:

```sh
npx t3extensions install https://t3extensions.com/<owner>/<name>
npx t3extensions path
```

In T3 Code, open **View -> Use Custom Frontend...**, paste `~/.t3-extensions/active`, and choose **Trust and Use**. Switching frontends (`install` / `use`), updating (`update`), and rolling back (`rollback`) write `index.html` last so T3 Code reloads automatically with no background server.

## Publish a custom frontend

Tell your agent inside your fork's repo:

```text
Read https://t3extensions.com/publish.md and publish my frontend.
```

Or run:

```sh
npx t3extensions publish ./apps/web/dist \
  --name "Your Frontend" \
  --summary "One-sentence summary." \
  --t3-version "0.1.17" \
  --screenshot ./preview.webp
```

## Development

```sh
npm test
npm run registry:build
npm run site:build
```

Independent community project. Not affiliated with T3 Tools, Inc. MIT licensed.
