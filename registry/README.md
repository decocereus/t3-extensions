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

## Build and verification

`npm run registry:build` validates every file in `registry/namespaces/`, compiles `site/public/r/registries.json`, fetches each live manifest to generate `site/public/registry.json`, `site/src/data/registry.json`, and `llms.txt` guides.
