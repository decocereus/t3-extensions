# t3extensions

Decentralized custom frontend registry CLI for T3 Code, modeled after shadcn registries. Zero runtime dependencies, Node.js 18+.

## Install a custom frontend

```sh
# Install directly from any author's manifest URL (no central registry required)
npx t3extensions install https://raw.githubusercontent.com/owner/repo/main/t3/my-ui.json

# Install a registered namespace frontend
npx t3extensions install @owner/name

# Register a private or team namespace in ~/.t3-extensions/config.json
npx t3extensions registry add @team https://internal.example.com/t3/{name}.json
npx t3extensions install @team/my-ui

# Or activate any direct archive URL or local apps/web/dist folder
npx t3extensions use https://example.com/dist.tar.gz --sha256 <hex>
npx t3extensions use ./apps/web/dist

# Print the watched folder path for T3 Code -> View -> Use Custom Frontend...
npx t3extensions path
```

## Update and roll back

```sh
npx t3extensions update --check
npx t3extensions update
npx t3extensions rollback
```

A frontend can offer different builds for different T3 Code versions. On macOS the CLI reads the version of the apps in `/Applications` and takes the build that fits. Elsewhere, or to choose yourself, pass `--t3-version 0.1.18`.

In a manifest, `install.builds` maps a T3 Code version to its build. End a version with `.*` to cover all that start with it, such as `0.1.18-nightly.*`. `install.url` is used when no build fits.

## Publish your own frontend

Your frontend's code, manifest (`t3/<name>.json`), and release archive all live in **your own GitHub repo**.

```sh
# 1. Build dist.tar.gz, upload a GitHub Release to your repo, and write t3/<name>.json
#    Users can install it immediately by raw URL with zero central PR.
npx t3extensions init ./apps/web/dist \
  --title "My Frontend" \
  --summary "Short description." \
  --t3-version 0.1.18 \
  --screenshot ./preview.webp

# 2. Optional one-time PR to register @your-github on t3extensions.com
#    Future updates only need `init` in your own repo.
npx t3extensions publish ./apps/web/dist \
  --title "My Frontend" \
  --summary "Short description." \
  --t3-version 0.1.18 \
  --screenshot ./preview.webp
```
