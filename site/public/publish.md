# Publish a Custom T3 Code Frontend to t3extensions.com

Read this guide when an author asks you to list their custom T3 Code frontend on `https://t3extensions.com`.

## Prerequisites

- Node.js 18+ and npm
- GitHub CLI (`gh`) signed in as the author (`gh auth status`)
- A public GitHub repository with the frontend source code
- At least one screenshot (WebP or JPEG under 650 KB, or an `https://` image URL)

## 1. Build the frontend (skip if already built)

Build from a matching `pingdotgg/t3code` release tag with backend URLs unset so the desktop bridge stays intact:

```sh
cd apps/web && VITE_HTTP_URL= VITE_WS_URL= vp build
```

Confirm `apps/web/dist/index.html` exists and remove any private files (`studio-connect.json`, `.env`).

## 2. Publish with one CLI command

```sh
npx --yes t3extensions@latest publish ./apps/web/dist \
  --name "Your Frontend Name" \
  --summary "One-sentence summary of what it changes." \
  --t3-version "0.1.17" \
  --screenshot ./preview.webp \
  --tags "layout,profiles"
```

Add `--dry-run` first to preview the generated listing without creating a release or PR.

What `publish` does:
1. Validates `index.html`, blocks symlinks and private files, packs `dist.tar.gz`, and computes its SHA-256.
2. Uploads `dist.tar.gz` to a GitHub Release on your repo via `gh`.
3. Forks `decocereus/t3-extensions` (if needed) and opens a PR adding `registry/listings/<github-user>--<name>.json`. Re-running for a newer `--t3-version` keeps older builds in `install.builds`.

## 3. After merge

Automated CI checks the PR, a reviewer inspects the repo diff and merges, and Vercel auto-deploys within a minute. Share this single line with users:

```text
Set up https://t3extensions.com/<owner>/<name>/llms.txt for me.
```
