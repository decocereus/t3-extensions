# t3extensions

Install, switch, update, and publish custom frontends for T3 Code. Requires Node.js 18+.

## Usage

```sh
# Install a listed custom frontend into ~/.t3-extensions/active
npx t3extensions install https://t3extensions.com/owner/name

# Or use a direct HTTPS archive URL or local apps/web/dist folder
npx t3extensions use https://example.com/dist.tar.gz --sha256 <hex>
npx t3extensions use ./apps/web/dist

# Print the watched folder path for T3 Code -> View -> Use Custom Frontend...
npx t3extensions path

# Check for updates, update, or roll back
npx t3extensions update --check
npx t3extensions update
npx t3extensions rollback

# Publish your own custom frontend to t3extensions.com
npx t3extensions publish ./apps/web/dist \
  --name "My Frontend" \
  --summary "Short description." \
  --t3-version 0.1.17 \
  --screenshot ./preview.webp
```
