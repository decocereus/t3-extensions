import { execFileSync } from "node:child_process";
import { sign } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { root } from "../host/registry.mjs";
import { compile } from "../scripts/compile.mjs";
import {
  hash,
  resolveRelease,
  verify,
  versionOf,
  readJSON,
  writeJSON,
} from "../scripts/upstream-lib.mjs";
import { overlayId, releasePath, authenticate, endpoint, maxBytes } from "../scripts/prebuilt.mjs";

const dir = join(root, "dist");
const archive = join(dir, "frontend.tgz");
const manifest = join(dir, "manifest.json");
const action = process.argv[2];
const version = versionOf(process.argv[3] || readJSON(join(root, "integration/upstream.json")).tag);
const { T3_RELEASE_ORIGIN: origin, T3_PUBLISH_TOKEN: token } = process.env;
const auth = () => ({ Authorization: "Bearer " + token });
async function send(file, name) {
  const res = await fetch(endpoint(origin) + releasePath(version) + name, {
    method: "PUT",
    headers: { ...auth(), "Content-Length": String(statSync(file).size) },
    body: createReadStream(file),
    duplex: "half",
    redirect: "error",
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok) throw Error("Publishing " + name + " failed (" + res.status + ").");
}
if (action === "build") {
  const pin = resolveRelease(version);
  const target = join(root, ".build", "release");
  if (existsSync(target) || existsSync(archive)) throw Error("Use a clean release checkout.");
  compile(pin, target, { fresh: true, check: true });
  verify(target);
  if (existsSync(join(target, "studio-connect.json"))) throw Error("Live frontend refused.");
  mkdirSync(dir, { recursive: true });
  execFileSync("tar", ["-czf", archive, "-C", target, "."], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  writeJSON(join(dir, "pin.json"), pin);
  if (statSync(archive).size > maxBytes) throw Error("Release exceeds the Worker upload limit.");
} else if (action === "sign") {
  const pin = readJSON(join(dir, "pin.json"));
  if (pin.tag !== "v" + version || pin.commit !== process.env.T3_COMMIT)
    throw Error("Upstream pin changed.");
  const release = {
    format: 1,
    tag: pin.tag,
    commit: pin.commit,
    overlay: overlayId(),
    sha256: hash(archive),
    bytes: statSync(archive).size,
    revision: process.env.GITHUB_SHA,
  };
  const signature = sign(
    null,
    Buffer.from(JSON.stringify(release)),
    process.env.T3_RELEASE_SIGNING_KEY,
  ).toString("base64");
  authenticate({ release, signature }, version);
  writeJSON(manifest, { release, signature });
  console.log(release);
} else if (action === "publish" || action === "needed") {
  if (!origin || !token) throw Error("Configure the release Worker before publishing.");
  const url = endpoint(origin) + releasePath(version) + "manifest.json";
  const res = await fetch(url, {
    headers: auth(),
    redirect: "error",
    signal: AbortSignal.timeout(12000),
  });
  if (res.ok) {
    authenticate(await res.json(), version);
    console.log("present");
  } else if (res.status !== 404) throw Error("Release lookup failed (" + res.status + ").");
  else if (action === "needed") console.log("missing");
  else {
    const envelope = readJSON(manifest);
    const release = authenticate(envelope, version);
    if (release.sha256 !== hash(archive)) throw Error("Unexpected artifact.");
    await send(archive, release.sha256 + ".tgz");
    await send(manifest, "manifest.json");
    const check = await fetch(url, { headers: auth(), redirect: "error" });
    if (!check.ok || authenticate(await check.json(), version).sha256 !== release.sha256)
      throw Error("Published release could not be verified.");
    console.log("Published", release.tag);
  }
} else throw Error("Use build, sign, needed or publish.");
