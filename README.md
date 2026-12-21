# t3extensions

Decentralized registry directory and zero-dependency CLI (`npx t3extensions`) for custom T3 Code frontends at [t3extensions.com](https://t3extensions.com), modeled after shadcn registries.

The earlier plugin host, SDK, and Studio/Clips editors are archived on git tags `archive/plugin-host-v2` and `studio-6106`.

## Use a custom frontend

Requires Node.js 18+ and T3 Code desktop.

Install directly from any author's manifest URL with zero central approval:

```sh
npx t3extensions install https://raw.githubusercontent.com/<owner>/<repo>/main/t3/<name>.json
```

Or install a registered namespace shorthand:

```sh
npx t3extensions install @owner/name
npx t3extensions path
```

Private or team registries live in `~/.t3-extensions/config.json`:

```sh
npx t3extensions registry add @team https://internal.example.com/t3/{name}.json
npx t3extensions install @team/workspace
```

In T3 Code, open **View -> Use Custom Frontend...**, paste `~/.t3-extensions/active`, and choose **Trust and Use**. Switching frontends (`install` / `use`), updating (`update`), and rolling back (`rollback`) write `index.html` last so T3 Code reloads automatically with no background server.

## Publish a custom frontend

Your frontend's source code, manifest (`t3/<name>.json`), and release archive stay in **your own repo**.

Tell your coding agent inside your repo:

```text
Read https://t3extensions.com/publish.md and publish my frontend.
```

Or run from your terminal:

```sh
# Share immediately by raw manifest URL (no PR to this repo needed)
npx t3extensions init ./apps/web/dist \
  --title "Your Frontend" \
  --summary "One-sentence summary." \
  --t3-version "0.1.18" \
  --screenshot ./preview.webp

# Optional one-time PR to register @your-github on t3extensions.com
npx t3extensions publish ./apps/web/dist \
  --title "Your Frontend" \
  --summary "One-sentence summary." \
  --t3-version "0.1.18" \
  --screenshot ./preview.webp
```

## Public schemas and index

- Frontend manifest schema: `https://t3extensions.com/schema/frontend.json`
- Namespace registration schema: `https://t3extensions.com/schema/namespace.json`
- Namespace map: `https://t3extensions.com/r/registries.json`

## Development

```sh
npm test
npm run registry:build
npm run site:build
```

Independent community project. Not affiliated with T3 Tools, Inc. MIT licensed.
