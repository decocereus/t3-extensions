# t3ext

Install and switch custom frontends and composable `.t3ext` extensions for T3 Code.

## Usage

```sh
# Browse listings from https://t3extensions.com/registry.json
npx t3ext list
npx t3ext search profiles
npx t3ext info t3extensions/shell

# Activate a listed frontend, a direct HTTPS archive URL, or a local build folder
npx t3ext use t3extensions/shell
npx t3ext use https://example.com/dist.tar.gz --sha256 <hex>
npx t3ext use ./apps/web/dist

# Print the watched folder path for T3 Code -> View -> Use Custom Frontend...
npx t3ext path

# Or serve the active frontend over a signed localhost URL
npx t3ext serve --port 5733

# Install or remove composable .t3ext extensions
npx t3ext add owner/extension
npx t3ext remove extension-id

# Inspect or reset state
npx t3ext status
npx t3ext reset
```
