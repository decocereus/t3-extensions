# Decentralized namespace registry

Modeled after shadcn registries. Your frontend's source code, manifest JSON (`t3/<name>.json`), and release archive all live in **your own GitHub repository**.

## Zero-PR sharing

Follow the [publishing guide](https://t3extensions.com/docs/publishing) to prepare your build and screenshots. Run `npx t3extensions init` with the build path, title, summary, tested version, and screenshot. The CLI uploads a GitHub Release and writes `t3/<name>.json` matching [schema/frontend.json](https://t3extensions.com/schema/frontend.json). Commit and push the manifest, then share the raw URL.

```sh
npx t3extensions install https://raw.githubusercontent.com/<owner>/<repo>/main/t3/<name>.json
```

## One-time namespace registration

To get short `@owner/name` installs and a directory page on [t3extensions.com](https://t3extensions.com), open one PR adding `registry/namespaces/<github-username>.json` matching [schema/namespace.json](https://t3extensions.com/schema/namespace.json):

```json
{
  "$schema": "https://t3extensions.com/schema/namespace.json",
  "namespace": "@alice",
  "url": "https://raw.githubusercontent.com/alice/t3-frontends/main/t3/{name}.json",
  "homepage": "https://github.com/alice/t3-frontends",
  "items": ["focus"]
}
```

To upload a release and open that PR together, replace `init` with `publish` in the [example command](https://t3extensions.com/docs/publishing#check-the-package) and remove `--dry-run`. After the PR merges, update the manifest in your own repo for future releases.

## Automatic merges and updates

`.github/workflows/registry.yml` runs when a namespace PR changes and about every 30 minutes.

1. **Review:** `scripts/review-listings.mjs` checks each open namespace PR with code from `main`. The PR may change only its author's namespace file, and every archive must match its SHA-256.
2. **Merge:** `scripts/merge-listings.mjs` merges PRs that pass and comments on the rest. GitHub accounts under 30 days old wait for a maintainer.
3. **Sync:** `scripts/sync-listings.mjs` copies changed author manifests into `registry/manifests/` after verifying them. That commit deploys the site. A broken manifest keeps its last verified copy.
4. **Report:** `scripts/report-listings.mjs` opens an issue mentioning the author when an update fails or a download is missing, and closes it once fixed. Network errors only show in the run log.

GitHub skips most scheduled runs for this repository, so a Cloudflare Worker in `scheduler/` starts the workflow every 30 minutes. GitHub's own schedule stays on as a backup. The Worker needs a fine-grained GitHub token for this repository with only **Actions: write**. To replace an expired token, run `npx wrangler secret put GITHUB_TOKEN --config scheduler/wrangler.jsonc`. To deploy changes, run `npx wrangler deploy --config scheduler/wrangler.jsonc`.

To block an author, add their GitHub username in lowercase and account ID to `registry/blocked.json`, such as `{ "alice": 12345 }`, and push. Get the ID with `gh api users/alice -q .id`. This removes their listings and stops automatic merges, even if they rename the account. Anyone who already installed their frontend keeps it.

To hold a PR, convert it to a draft. To stop all automation, disable the Registry workflow in the Actions tab. The Worker can't start a disabled workflow.

## Curated listings

Maintainers can list MIT-licensed frontends under `@t3-curated` without registering the author's GitHub name. Store one manifest per project in `registry/curated/`. Credit the author, link the original post, and pin the source and setup guide to the reviewed commit. Use the author's versioned release with its SHA-256 when a standalone build is available. Otherwise use `install.type: "llms"` and link the build guide.

Keep licensed screenshots in `site/public/previews/` and their notices in `site/public/THIRD-PARTY-NOTICES.txt`. For an original illustration, use `site/public/previews/<name>.svg` and leave the screenshot list empty.

Run `npm run registry:verify-curated` before publishing or updating these entries. It compares license terms, checks guide links, and verifies release downloads with the same checksum and archive checks used for submissions. Authors can [request a correction or removal](https://github.com/decocereus/t3-extensions/issues/new) or register their own namespace.

## Build and verification

`npm run registry:build` validates every file in `registry/namespaces/`, compiles `site/public/r/registries.json`, and reads the verified copies in `registry/manifests/` to generate `site/public/registry.json`, `site/src/data/registry.json`, and `llms.txt` guides. Run `npm run registry:sync` first to pull authors' latest manifests.
