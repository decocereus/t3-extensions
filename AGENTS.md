# t3extensions

Community directory (`site/`), JSON registry (`registry/`), and zero-dependency Node 18+ CLI (`cli/`, published as `t3extensions`) for custom T3 Code frontends at `https://t3extensions.com`.

## Core Principles

- **Simple systems, minimal surface:** Keep `cli/` zero-dependency and Node 18+ compatible. T3 Code natively watches `~/.t3-extensions/active`, so avoid background daemons, custom shells, or companion processes.
- **Verify every release:** `registry/validate.mjs` and `scripts/review-listings.mjs` enforce PR ownership, HTTPS URLs, SHA-256 checksums, and archive safety before merge.
- **Automated listings:** `.github/workflows/registry.yml` merges passing namespace PRs and syncs author manifests into `registry/manifests/`. It has write access, so never check out or run PR code there.
- **Automated releases:** Pushing to `main` auto-deploys `site/` to Vercel (`t3extensions.com`), and bumping `cli/package.json` auto-publishes to npm via OIDC Trusted Publishing (`.github/workflows/publish-cli.yml`).

## Verification

- Run `npm test` and `npm run site:build` before pushing.
