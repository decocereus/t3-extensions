// Builds the Studio and Clips frontends, or the extensions named on the command line.
//   node scripts/build-extensions.mjs [--check] [id ...]
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ensureToolchain } from "./toolchain.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const plugins = join(root, "plugins");
const bundled = ["studio", "clips"];

/**
 * Builds each extension into its own `web/dist`. `check` also type-checks the SDK and bundled pages.
 * Other directories in plugins/ can hold unreviewed installs, so only named ones are built.
 */
export async function buildExtensions({ ids = bundled, check = false } = {}) {
  for (const id of ids)
    if (!/^[a-z][a-z0-9.-]*$/.test(id) || !existsSync(join(plugins, id, "web/index.html")))
      throw Error("No frontend source for extension " + id + ".");
  ensureToolchain();
  const { buildWeb, typecheck } = await import("../packages/web-build/build.mjs");
  if (check) typecheck();
  await Promise.all(
    ids.map(async (id) => {
      await buildWeb(join(plugins, id));
      console.log("Built " + id + ".");
    }),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { check: { type: "boolean", default: false } },
  });
  await buildExtensions({ check: values.check, ...(positionals.length && { ids: positionals }) });
}
