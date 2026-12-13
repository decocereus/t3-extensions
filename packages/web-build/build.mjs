import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const here = realpathSync(dirname(fileURLToPath(import.meta.url)));
const modules = join(here, "node_modules");
const sdk = join(here, "../sdk");
// T3 Code ships Electron 44. Older targets would rewrite the theme's light-dark() colors.
const target = "chrome140";

/** Fails when a bundle contains code from outside the extension, the SDK and the locked toolchain. */
function ownSources(allowed) {
  return {
    name: "own-sources",
    generateBundle() {
      for (const id of this.getModuleIds()) {
        const file = id.split("?")[0];
        if (file.startsWith("\0") || !file.includes(sep)) continue;
        if (!allowed.some((dir) => file.startsWith(dir + sep)))
          this.error("Imports must stay inside the extension. Found " + relative(here, file));
      }
    },
  };
}

/** The host serves views under a policy that blocks inline scripts and other origins. */
function checkPage(file) {
  const html = readFileSync(file, "utf8");
  const scripts = [...html.matchAll(/<script\b([^>]*)>([^]*?)<\/script>/g)];
  const links = [...html.matchAll(/\b(?:src|href)="([^"]*)"/g)].map((match) => match[1]);
  if (
    !scripts.length ||
    scripts.some(([, attributes, body]) => !/\bsrc=/.test(attributes) || body.trim())
  )
    throw Error("Expected external scripts only in " + file);
  if (links.some((link) => !link.startsWith("./")))
    throw Error("Expected relative asset paths in " + file);
}

/** Bundles `<plugin>/web/index.html` into `<plugin>/web/dist`. */
export async function buildWeb(plugin) {
  const root = join(realpathSync(plugin), "web");
  await build({
    configFile: false,
    envDir: false,
    publicDir: false,
    logLevel: "warn",
    root,
    base: "./",
    // An inline config stops the search for PostCSS config files in parent directories.
    css: { postcss: { plugins: [] } },
    plugins: [ownSources([dirname(root), sdk, modules])],
    oxc: { jsx: { runtime: "automatic", development: false } },
    resolve: {
      alias: [
        { find: /^@t3\/sdk$/, replacement: join(sdk, "index.ts") },
        { find: /^@t3\/sdk\/(react|ui)$/, replacement: join(sdk, "$1.tsx") },
        { find: /^@t3\/sdk\/theme\.css$/, replacement: join(sdk, "theme.css") },
        { find: /^(react|react-dom|lucide-react)(\/.*)?$/, replacement: join(modules, "$1$2") },
      ],
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
      sourcemap: false,
      target,
      assetsInlineLimit: 0,
      modulePreload: { polyfill: false },
    },
  });
  checkPage(join(root, "dist/index.html"));
}

export function typecheck() {
  const { status, error } = spawnSync(
    process.execPath,
    [join(modules, "typescript/bin/tsc"), "-p", join(here, "tsconfig.json")],
    { stdio: "inherit" },
  );
  if (error) throw error;
  if (status !== 0) throw Error("Type checking failed.");
}
