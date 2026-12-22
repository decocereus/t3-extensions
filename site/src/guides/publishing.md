---
title: Publishing
summary: Share a frontend from your repository and optionally list it under your GitHub username.
description: Package a T3 Code frontend with t3extensions init, publish a GitHub Release, share the raw manifest URL, and register a namespace for short installs.
---

## Prepare your build

You'll need Node.js 18 or newer, npm, a public GitHub repository, and the GitHub CLI signed in to an account that can publish releases. Check `gh auth status` and the repository's `origin` before you start.

Build from the T3 Code version you tested. For a T3 Code checkout with dependencies installed, run this from the repository root in a POSIX shell.

```sh
(cd apps/web && VITE_HTTP_URL= VITE_WS_URL= vp build)
```

Check that `apps/web/dist/index.html` exists. Remove private files and symlinks. Prepare one to four screenshots as WebP or JPEG files under 650 KB each, or use HTTPS image URLs.

## Check the package

Replace the example title, summary, tested version, GitHub username, and screenshot path. This dry run checks the local package without uploading a release or writing a manifest.

```sh
npx t3extensions init ./apps/web/dist \
  --title "Focus" \
  --summary "Center the active thread and dim the sidebar." \
  --t3-version "0.1.18" \
  --screenshot ./preview.webp \
  --github your-username \
  --dry-run
```

## Share a manifest URL

When you're ready, remove `--dry-run` and run the command again. The CLI uploads an archive to a GitHub Release in your repository and writes a manifest. For the example above, the file is `t3/focus.json`.

> The default release tag includes the frontend name and date. Another upload with the same tag replaces the archive. Use a new `--tag` when you need to preserve an earlier build.

Review, commit, and push the manifest. Check that the raw URL printed by the CLI serves JSON. Share that URL with anyone who wants to install the frontend. This works without a directory listing.

## Register a namespace

For a short name like `@alice/focus`, open the [namespace form](/submit#by-web) after the manifest is live. Enter your GitHub username, URL template, and frontend names. Review the JSON and open a pull request from that account.

The `publish` command can also open the pull request. It runs `init` again, so use the form if you've already uploaded your release. Check that the pushed manifest matches the archive before the registry verifies it.

## Release an update

Run `init` with your new build and tested version. Use the same frontend name and a fresh release tag. Push the updated manifest to the same path. Existing users can now [check for updates](/docs/updates#update-a-build).

A new release of a listed frontend needs no registry change. To add another frontend, include its name in your namespace's `items` list and keep the names already registered.
