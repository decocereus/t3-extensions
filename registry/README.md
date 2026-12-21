# Decentralized namespace registry

Modeled after shadcn registries. Your frontend's source code, manifest JSON (`t3/<name>.json`), and release archive all live in **your own GitHub repository**.

## Zero-PR sharing

Run `npx t3extensions init ./apps/web/dist` in your repo to upload a GitHub Release on your repo and write `t3/<name>.json` matching [schema/frontend.json](https://t3extensions.com/schema/frontend.json). Anyone can install it immediately with:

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

Or run `npx t3extensions publish ./apps/web/dist` to open that PR automatically. Once merged, future releases only need `npx t3extensions init` in your own repo.

## Build and verification

`npm run registry:build` validates every file in `registry/namespaces/`, compiles `site/public/r/registries.json`, fetches each live manifest to generate `site/public/registry.json`, `site/src/data/registry.json`, and `llms.txt` guides.
