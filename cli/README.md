# t3ext

Install and switch custom frontends and composable `.t3ext` extensions for T3 Code.

## Usage

```sh
# Browse listings from https://t3extensions.com/registry.json
npx t3extensions list
npx t3extensions search profiles
npx t3extensions info t3extensions/shell

# Activate a listed frontend, a direct HTTPS archive URL, or a local build folder
npx t3extensions use t3extensions/shell
npx t3extensions use https://example.com/dist.tar.gz --sha256 <hex>
npx t3extensions use ./apps/web/dist

# Print the watched folder path for T3 Code -> View -> Use Custom Frontend...
npx t3extensions path

# Or serve the active frontend over a signed localhost URL
npx t3extensions serve --port 5733

# Install or remove composable .t3ext extensions
npx t3extensions add owner/extension
npx t3extensions remove extension-id

# Inspect or reset state
npx t3extensions status
npx t3extensions reset
```
