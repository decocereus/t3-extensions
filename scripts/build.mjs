import { run } from "./upstream.mjs";
await run(process.argv.includes("--prepare-only") ? "overlay" : "build", process.argv.slice(2));
