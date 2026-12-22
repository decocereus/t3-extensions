#!/usr/bin/env node
// Adds the files in src/ to an official T3 Code client build.
//   node frontends/focus/build.mjs <t3-client-dir> <out-dir>
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const [client, out] = process.argv.slice(2).map((path) => resolve(path));
if (!client || !out) throw new Error("Usage: build.mjs <t3-client-dir> <out-dir>");

const src = new URL("./src/", import.meta.url);
const index = await readFile(join(client, "index.html"), "utf8");
if (!index.includes("</head>") || index.includes("/focus.js")) throw new Error("Expected an unmodified T3 Code index.html.");

await mkdir(out, { recursive: true });
if ((await readdir(out)).length) throw new Error(`${out} is not empty.`);
await cp(client, out, { recursive: true });
await cp(src, out, { recursive: true });
await writeFile(join(out, "index.html"), index.replace("</head>", '  <link rel="stylesheet" href="/focus.css" />\n    <script src="/focus.js"></script>\n  </head>'));
console.log(`Built Focus in ${out}`);
