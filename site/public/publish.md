# Publish a custom T3 Code frontend

Use this guide to help an author share a frontend. The source, manifest, and release archive stay in the author's GitHub repository. A public listing is optional.

## 1. Check the repository

Confirm the target repository, GitHub account, frontend name, and tested T3 Code version. Check the Git remote, Node.js 18 or newer, npm, and `gh auth status`. Get one to four public screenshots as HTTPS URLs or local WebP or JPEG files under 650 KB each.

If the frontend needs building, start from the matching T3 Code release and run this from the repository root in a POSIX shell.

```sh
(cd apps/web && VITE_HTTP_URL= VITE_WS_URL= vp build)
```

Verify that `apps/web/dist/index.html` exists. Check the build and screenshots for private data. Exclude credentials, local configuration, and symlinks.

## 2. Check the package locally

Replace the examples with the author's details. Use `--summary` for the tagline and `--description` for the plain-text About section (10–2,000 characters). Preserve existing copy, display name and social links on updates unless the author asks to change them. Show the author the copy, planned files and destination before uploading.

```sh
npx --yes t3extensions@latest init ./apps/web/dist \
  --title "Focus" \
  --summary "A reading mode for long threads." \
  --description "Move your pointer to the left edge to bring back the sidebar." \
  --t3-version "0.1.18" \
  --screenshot ./preview.webp \
  --github your-username \
  --dry-run
```

## 3. Upload and share the release

With the author's approval, rerun the checked command without `--dry-run`. Use a fresh `--tag` to avoid replacing an existing release asset. The CLI uploads an archive to the repository's GitHub Releases and writes `t3/<name>.json` with its SHA-256 checksum.

Review the manifest against the [frontend schema](https://t3extensions.com/schema/frontend.json). Commit and push that file when authorized. Check the printed raw URL with `npx t3extensions info` before sharing the install command.

## 4. List the frontend if requested

For short installs such as `@alice/focus`, use the [namespace form](https://t3extensions.com/submit#by-web) to create or edit `registry/namespaces/<github-user>.json`. Retain all existing item names. Open a pull request from the matching GitHub account after the manifest is public.

The CLI's `publish` command accepts the same build arguments as `init`. It runs the upload again and opens a namespace pull request. If you use it, check the release tag first, push the updated manifest, and verify that the registry checks pass.

For a new version of a listed frontend, update the build and push its manifest to the existing path. See [Publishing](https://t3extensions.com/docs/publishing) for details.
