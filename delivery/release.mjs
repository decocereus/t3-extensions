import { join, resolve } from "node:path";
import { readJSON, root, versionOf } from "../scripts/upstream-lib.mjs";
import { createFeed } from "./feed.mjs";

const dist = join(root, "dist");
const artifacts = join(dist, "extensions");
const catalog = join(dist, "catalog");
const [action, ...args] = process.argv.slice(2);
const privateKey = process.env.T3_RELEASE_SIGNING_KEY;
const feed = () =>
  createFeed({ origin: process.env.T3_RELEASE_ORIGIN, token: process.env.T3_PUBLISH_TOKEN });

async function host(action) {
  const { buildHost, signHost, hostPublished, publishHost } = await import("./host.mjs");
  const version = versionOf(args[0] || readJSON(join(root, "integration/upstream.json")).tag);
  if (action === "build") await buildHost({ dir: dist, version });
  else if (action === "sign")
    console.log(
      signHost({
        dir: dist,
        version,
        commit: process.env.T3_COMMIT,
        revision: process.env.GITHUB_SHA,
        privateKey,
      }),
    );
  else if (action === "needed")
    console.log((await hostPublished({ feed: feed(), version })) ? "present" : "missing");
  else
    console.log(
      (await publishHost({ dir: dist, feed: feed(), version }))
        ? "Published v" + version
        : "present",
    );
}

async function extension(action, ...ids) {
  const lib = await import("./extensions.mjs");
  const extensions = ids.length ? ids.map((id) => lib.source(id)) : lib.sources();
  if (action === "pack") {
    await lib.packExtensions({ dir: artifacts, extensions });
    for (const { id, version } of extensions) console.log("Packed", id, version);
  } else if (action === "needed") {
    const remote = feed();
    const missing = [];
    for (const extension of extensions) {
      const saved = await lib.extensionPublished({ dir: artifacts, feed: remote, extension });
      if (!saved) missing.push(extension.id);
      else if (!saved.matches)
        console.error(
          extension.id,
          extension.version,
          "is already published with other contents. Bump its version to release this change.",
        );
    }
    console.log(missing.join(" "));
  } else if (action === "sign") {
    for (const extension of extensions)
      console.log(lib.signPackage({ dir: artifacts, extension, privateKey }));
  } else if (action === "publish") {
    const remote = feed();
    for (const extension of extensions)
      console.log(
        (await lib.publishExtension({ dir: artifacts, feed: remote, extension }))
          ? "Published"
          : "Already published",
        extension.id,
        extension.version,
      );
  } else throw Error("Use extension pack, needed, sign or publish, then optional IDs.");
}

async function index(action) {
  const lib = await import("./extensions.mjs");
  if (action === "prepare") {
    const extensions = lib.sources();
    const next = await lib.prepareCatalog({ dir: catalog, artifacts, feed: feed(), extensions });
    console.log(next ? "changed" : "current");
  } else if (action === "sign") lib.signCatalog({ dir: catalog, privateKey });
  else if (action === "publish")
    console.log(
      "Published catalog",
      (await lib.publishCatalog({ dir: catalog, feed: feed() })).revision,
    );
  else throw Error("Use catalog prepare, sign or publish.");
}

async function companion(action, file) {
  if (action !== "pack" || !file) throw Error("Use companion pack, then a new .tgz path.");
  const { packCheckout } = await import("./current.mjs");
  const { companion, overlay } = packCheckout(resolve(file));
  console.log("Packed companion", companion.revision.slice(0, 12), "for host", overlay);
}

if (["build", "sign", "needed", "publish"].includes(action)) await host(action);
else if (action === "extension") await extension(...args);
else if (action === "catalog") await index(...args);
else if (action === "companion") await companion(...args);
else
  throw Error("Use build, sign, needed or publish, or start with extension, catalog or companion.");
