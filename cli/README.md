# t3extensions

Use Node.js 22 or newer with npm. Pick a project at https://t3extensions.com and copy its listing link.

```sh
npx t3extensions list
npx t3extensions search profiles
npx t3extensions info https://t3extensions.com/owner/name
npx t3extensions install https://t3extensions.com/owner/name
```

Replace the sample link with a listing that has a downloadable release. The CLI chooses `use` for a frontend and `add` for an extension. For CLI 0.1.0, use the slug commands below.

For a frontend, open **View → Use Custom Frontend** in T3 Code desktop once and paste the folder printed by the CLI. Review the code before trusting it. Switching later updates the same folder. For an extension, take the folder printed by `add` to **Extensions → Install local** in the Shell and review permissions. Source and bundled examples have no separate download.

```sh
npx t3extensions use owner/frontend
npx t3extensions use https://example.com/dist.tar.gz --sha256 <hex>
npx t3extensions use ./apps/web/dist
npx t3extensions path
npx t3extensions serve --port 5733
npx t3extensions add owner/extension
npx t3extensions remove extension-id
npx t3extensions status
npx t3extensions reset
```

Select **View → Restore Bundled Frontend** to return to the built-in T3 Code interface.
