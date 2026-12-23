---
title: Publishing
headline: "Publish a T3 Code\nfrontend on GitHub"
summary: Share a frontend from your repository and optionally list it under your GitHub username.
description: Package a T3 Code frontend, publish a GitHub release, and share a link people can use to install it.
---

## Prepare your build

You'll need Node.js 18 or newer, npm, a public GitHub repository, and the GitHub CLI signed in to an account that can publish releases. Check `gh auth status` and the repository's `origin` before you start.

Build from the T3 Code version you tested. For a T3 Code checkout with dependencies installed, run this from the repository root in a POSIX shell.

```sh
(cd apps/web && VITE_HTTP_URL= VITE_WS_URL= vp build)
```

Check that `apps/web/dist/index.html` exists. Remove private files and symlinks. Prepare one to four screenshots as WebP or JPEG files under 650 KB each, or use HTTPS image URLs.

## Check the package

Replace the example values with your own. This dry run checks the local package without uploading a release or writing a manifest.

```sh
npx t3extensions init ./apps/web/dist \
  --title "Focus" \
  --summary "A reading mode for long threads." \
  --description "Move your pointer to the left edge to bring back the sidebar." \
  --t3-version "0.1.18" \
  --screenshot ./preview.webp \
  --github your-username \
  --dry-run
```

## Customize your listing

Use `--summary` for the line under the title and `--description` for **About**. In 10–2,000 characters of plain text, tell people what they can try that the screenshot doesn't show.

To change just the copy, edit `tagline` or `description` in `t3/<name>.json` and push the file. The directory checks for changes about every 30 minutes. You don't need a new release.

Set `--author-name` for your display name and `--twitter @yourhandle` to link your X profile. The site uses your GitHub picture by default. To use your X picture first, set `author.url` to your X profile. The site fetches X pictures through [Unavatar](https://unavatar.io) at build time and shows initials if neither picture loads.

## Share a manifest URL

When you're ready, remove `--dry-run` and run the command again. The CLI uploads an archive to a GitHub Release in your repository and writes a manifest. For the example above, the file is `t3/focus.json`.

> The default release tag includes the frontend name and date. Another upload with the same tag replaces the archive. Use a new `--tag` when you need to preserve an earlier build.

Review, commit, and push the manifest. Check that the raw URL printed by the CLI serves JSON. Share that URL with anyone who wants to install the frontend. This works without a directory listing.

## Register a namespace

For a short name like `@alice/focus`, open the [namespace form](/submit#by-web) after the manifest is live. Enter your GitHub username, URL template, and frontend names. Review the JSON and open a pull request from that account.

The `publish` command can also open the pull request. It runs `init` again, so use the form if you've already uploaded your release. Check that the pushed manifest matches the archive before the registry verifies it.

The registry checks your pull request automatically and merges it when everything passes. If something fails, it comments with the reason and checks again about every 30 minutes. New GitHub accounts are reviewed by hand.

## Release an update

Run `init` with your new build and tested version. Use the same frontend name and a fresh release tag. Pass your description and author flags again because `init` rewrites these fields. Push the updated manifest to the same path. Existing users can now [check for updates](/docs/updates#update-a-build).

A new release of a listed frontend needs no registry change. The directory checks your manifest about every 30 minutes and shows the new version once the archive passes verification. Until then, it keeps the last verified version. If a new release fails or a download goes missing, the directory opens a GitHub issue that mentions you, and closes it once the listing works again. To add another frontend, include its name in your namespace's `items` list and keep the names already registered.
