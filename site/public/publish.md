# Publish a T3 Code Frontend or Extension to t3extensions.com

Read this guide when an author asks you to publish their custom T3 Code frontend or `.t3ext` extension to `https://t3extensions.com`.

## Prerequisites

- `node` 22+ and `npm`
- GitHub CLI (`gh`) signed in as the author's GitHub account (`gh auth status`)
- A public GitHub repository with the source code
- At least one screenshot (PNG, JPEG, or WebP) of the frontend or extension

## 1. Build the frontend (skip if already built)

For a custom T3 Code frontend fork, build from a matching T3 release tag with backend URLs unset so the desktop bridge stays intact:

```sh
cd apps/web && VITE_HTTP_URL= VITE_WS_URL= vp build
```

Confirm `apps/web/dist/index.html` exists and remove any private files (never include `studio-connect.json` or `.env`).

## 2. Publish with one CLI command

Run `npx --yes t3extensions@latest publish` pointing at the built `dist` folder (or `.tar.gz`/`.zip`/`.t3ext` archive):

```sh
npx --yes t3extensions@latest publish ./apps/web/dist \
  --name "Your Frontend Name" \
  --summary "Short description of what it adds (10-140 chars)." \
  --t3-version "0.1.17" \
  --screenshot ./preview.png \
  --tags "layout,productivity"
```

Add `--dry-run` first if you want to inspect the generated listing JSON before creating a GitHub Release and opening a PR.

What `publish` does automatically:

1. Validates `index.html`, rejects symlinks and private files, packs `dist.tar.gz`, and computes its SHA-256.
2. Creates a GitHub Release on the author's repo and uploads `dist.tar.gz`.
3. Validates the listing JSON against `registry/schema.json`.
4. Forks `decocereus/t3-extensions` (if needed) and opens a pull request adding `registry/listings/<github-user>--<name>.json`.

## 3. What happens next

1. Automated CI checks the PR: verifies PR author owns the listing, downloads the release archive to verify its SHA-256 and archive safety, and builds the site.
2. A reviewer inspects the linked source repository diff against upstream T3 Code and merges the PR.
3. Merging to `main` triggers an automatic Vercel deploy. Within a minute, both pages go live:
   - Directory page: `https://t3extensions.com/<owner>/<name>`
   - Agent setup link to share on X: `https://t3extensions.com/<owner>/<name>/llms.txt`

Share this line with users once merged:

```text
Set up https://t3extensions.com/<owner>/<name>/llms.txt for me.
```
