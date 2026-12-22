# t3extensions

Install, switch, and publish custom frontends for T3 Code desktop. Authors host their own releases. The [directory](https://t3extensions.com) and zero-dependency CLI accept a manifest URL or a registered name.

[Installation](https://t3extensions.com/docs) · [CLI reference](https://t3extensions.com/docs/cli) · [Updates and recovery](https://t3extensions.com/docs/updates) · [Publishing](https://t3extensions.com/docs/publishing)

The earlier plugin host, SDK, and Studio/Clips editors are archived on git tags `archive/plugin-host-v2` and `studio-6106`.

## Use a custom frontend

Requires Node.js 18+ and T3 Code desktop. A frontend can read your conversations, use connected environments, and run commands with your permissions. Check the source and tested versions with `npx t3extensions info` before installing.

Replace the example URL with the author's manifest URL.

```sh
npx t3extensions info https://example.com/t3/focus.json
npx t3extensions install https://example.com/t3/focus.json
```

Or replace `@owner/name` with the author's registered name.

```sh
npx t3extensions install @owner/name
npx t3extensions path
```

Private or team registries live in `~/.t3-extensions/config.json`.

```sh
npx t3extensions registry add @team https://internal.example.com/t3/{name}.json
npx t3extensions install @team/workspace
```

In T3 Code, open **View -> Use Custom Frontend...**, paste `~/.t3-extensions/active`, and choose **Trust and Use**. Switching frontends (`install` / `use`), updating (`update`), and rolling back (`rollback`) write `index.html` last so T3 Code reloads automatically with no background server.

## Publish a custom frontend

Your frontend's source code, manifest (`t3/<name>.json`), and release archive stay in **your own repo**.

Give your coding agent this prompt inside your repo.

```text
Read https://t3extensions.com/publish.md and publish my frontend.
```

Or use the CLI. Replace the example values and choose one of the following commands. Both upload a release. Commit and push the manifest the CLI writes.

```sh
# Share immediately by raw manifest URL (no PR to this repo needed)
npx t3extensions init ./apps/web/dist \
  --title "Your Frontend" \
  --summary "One-sentence summary." \
  --t3-version "0.1.18" \
  --screenshot ./preview.webp

# Publish a release and also open a namespace pull request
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
npm ci --prefix site
npm test
npm run site:build
npm test --prefix site
npm run site:dev
```

The site commands regenerate the directory and agent index. Edit the guides in [site/src/guides](site/src/guides) to update the documentation pages and [llms-full.txt](https://t3extensions.com/llms-full.txt) together.

The build generates a 1200 × 630 share image at `/og.png` and at `<page>/og.png` for each public page. A guide’s `headline` sets its search title and the two lines of text on its image. Use `\n` between lines. Listing cards use the first two uploaded screenshots when available. The build never fetches external screenshot URLs for these images.

### Analytics

The site sends events to PostHog. The public project token is in [analytics-config.ts](site/src/lib/analytics-config.ts). To use your own project, replace the token and host there.

Tracking runs only on `t3extensions.com`. It counts page views, successful copies, and clicks on Star on GitHub. Only GitHub can confirm actual stars. A per-tab [session ID](https://posthog.com/docs/data/sessions#custom-session-ids) expires after 30 minutes of inactivity or 24 hours in total. Page views include the referring domain and `utm_source`, `utm_medium` and `utm_campaign`. Events use canonical URLs and omit form values, query strings, fragments, and clipboard content. The site skips analytics for Do Not Track and Global Privacy Control.

Independent community project. Not affiliated with T3 Tools, Inc. MIT licensed.
