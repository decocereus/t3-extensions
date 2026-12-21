# Publish a Custom T3 Code Frontend

Read this guide when an author asks you to package, share, or list their custom T3 Code frontend.

Like shadcn registries, **your code, manifest (`t3/<name>.json`), and release archive all live in your own GitHub repository**. Nothing is uploaded to `decocereus/t3-extensions`.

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

## 2. Package and publish to your own repo (no central PR needed)

```sh
npx --yes t3extensions@latest init ./apps/web/dist \
  --title "Your Frontend Name" \
  --summary "One-sentence summary of what it changes." \
  --t3-version "0.1.18" \
  --screenshot ./preview.webp \
  --tags "layout,profiles"
```

What `init` does:
1. Validates `index.html`, blocks symlinks and private files, packs `<name>.tar.gz`, and computes its SHA-256.
2. Uploads `<name>.tar.gz` to a GitHub Release on **your** repo via `gh`.
3. Writes `t3/<name>.json` in your repo (matching `https://t3extensions.com/schema/frontend.json`). Re-running `init` for a newer `--t3-version` keeps older builds in `install.builds`.

Commit and push `t3/<name>.json` to GitHub. Anyone can install it immediately with zero central approval:

```sh
npx t3extensions install https://raw.githubusercontent.com/<owner>/<repo>/main/t3/<name>.json
```

## 3. Optional: Register your `@owner` namespace on t3extensions.com (one-time PR)

To get short `npx t3extensions install @owner/<name>` installs and a directory page on `https://t3extensions.com`, run `publish` once after pushing `t3/<name>.json`:

```sh
npx --yes t3extensions@latest publish ./apps/web/dist \
  --title "Your Frontend Name" \
  --summary "One-sentence summary of what it changes." \
  --t3-version "0.1.18" \
  --screenshot ./preview.webp \
  --tags "layout,profiles"
```

This opens a one-time PR on `decocereus/t3-extensions` adding `registry/namespaces/<github-user>.json` (matching `https://t3extensions.com/schema/namespace.json`). Future updates only need `npx t3extensions init` + `git push` in your own repo.
