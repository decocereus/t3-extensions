import { defineConfig } from "astro/config";
import sitemap from "@astrojs/sitemap";

export default defineConfig({
  site: "https://t3extensions.com",
  output: "static",
  trailingSlash: "never",
  markdown: { syntaxHighlight: false },
  integrations: [sitemap()],
  build: {
    format: "directory",
  },
});
