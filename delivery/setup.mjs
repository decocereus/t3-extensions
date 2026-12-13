// Bootstrap a private feed from a checked, signed local release. Never persist the Cloudflare API token.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { root } from "../host/registry.mjs";
import { authenticate, download, releasePath, settings } from "../scripts/prebuilt.mjs";
import { hash, readJSON, versionOf, writeJSON } from "../scripts/upstream-lib.mjs";

process.umask(0o077);
const id = process.env.CLOUDFLARE_ACCOUNT_ID;
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!/^[a-f0-9]{32}$/.test(id) || !token)
  throw Error("Provide a Cloudflare account ID and API token for Workers Scripts and R2 Storage.");
const wrangler = process.env.WRANGLER_BIN || "wrangler";
const config = join(root, "delivery/wrangler.jsonc");
const name = readJSON(config).name;
const github = "decocereus/t3-extensions";
const dir = join(root, "dist");
const envelope = readJSON(join(dir, "manifest.json"));
const version = versionOf(envelope.release.tag);
const release = authenticate(envelope, version);
if (hash(join(dir, "frontend.tgz")) !== release.sha256) throw Error("Archive mismatch.");
if (existsSync(settings))
  throw Error("A download feed already exists on this Mac. No changes made.");
const env = { ...process.env };
delete env.CLOUDFLARE_API_TOKEN;
delete env.CLOUDFLARE_ACCOUNT_ID;
const call = (file, args, opts = {}) =>
  execFileSync(file, args, { cwd: root, encoding: "utf8", env, ...opts });
const gh = (args, opts) => call("gh", args, opts);
const cf = (args) =>
  call(wrangler, [...args, "--config", config], {
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });
async function api(route) {
  const response = await fetch(
    "https://api.cloudflare.com/client/v4/accounts/" + id + "/" + route,
    {
      headers: { Authorization: "Bearer " + token },
      redirect: "error",
      signal: AbortSignal.timeout(25000),
    },
  );
  const body = await response.json();
  if (!response.ok || !body.success)
    throw Error(
      "Cloudflare " +
        route +
        " failed (" +
        response.status +
        "). Check R2 activation and account permissions.",
    );
  return body.result;
}
const state = join(dirname(settings), "publisher");
const secrets = join(state, "worker-secrets.json");
const progress = join(state, "setup.json");
const previous = existsSync(progress) ? readJSON(progress) : {};
if (previous.account && previous.account !== id)
  throw Error("Unfinished setup belongs to another account.");
const scripts = await api("workers/scripts");
const buckets = await api("r2/buckets");
if (!previous.origin && scripts.some((s) => s.id === name))
  throw Error("Another Worker already uses this name.");
if (!previous.bucket && buckets.buckets.some((b) => b.name === name))
  throw Error("Another bucket already uses this name.");
const repo = JSON.parse(gh(["api", "repos/" + github]));
if (!repo.private || !repo.permissions.admin)
  throw Error("Expected the private tools repository with admin access.");
const variables = JSON.parse(gh(["api", "repos/" + github + "/actions/variables"])).variables;
if (variables.some((v) => v.name === "T3_RELEASE_ORIGIN" && v.value !== previous.origin))
  throw Error("Another publisher already owns this repository.");
const names = JSON.parse(gh(["api", "repos/" + github + "/actions/secrets"])).secrets.map(
  (s) => s.name,
);
if (
  !names.includes("T3_RELEASE_SIGNING_KEY") ||
  (!previous.origin && names.includes("T3_PUBLISH_TOKEN"))
)
  throw Error("Check the repository release secrets first.");
mkdirSync(state, { recursive: true, mode: 0o700 });
if (!existsSync(secrets))
  writeFileSync(
    secrets,
    JSON.stringify({
      PUBLISH_TOKEN: randomBytes(32).toString("hex"),
      DOWNLOAD_TOKEN: randomBytes(32).toString("hex"),
    }),
    { flag: "wx", mode: 0o600 },
  );
const keys = readJSON(secrets);
if (!previous.bucket) {
  cf(["r2", "bucket", "create", name]);
  Object.assign(previous, { account: id, bucket: name });
  writeJSON(progress, previous);
}
if (!previous.origin) {
  const result = cf(["deploy", "--secrets-file", secrets]);
  const origin = result.match(/https:\/\/t3-extensions-releases\.[a-zA-Z0-9-]+\.workers\.dev/)?.[0];
  if (!origin)
    throw Error("Worker deployed without a workers.dev URL. Check the account subdomain.");
  previous.origin = origin;
  writeJSON(progress, previous);
}
const { origin } = previous;
const url = origin + releasePath(version) + "manifest.json";
for (let i = 0; i < 10; i++) {
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(6000) }).catch(
    () => null,
  );
  if (res?.status === 401) break;
  if (i === 9) throw Error("Cannot confirm that the Worker denies anonymous access.");
  await new Promise((resolve) => setTimeout(resolve, 3000));
}
call(process.execPath, ["delivery/release.mjs", "publish", version], {
  env: { ...env, T3_RELEASE_ORIGIN: origin, T3_PUBLISH_TOKEN: keys.PUBLISH_TOKEN },
  stdio: "inherit",
});
const reader = { origin, token: keys.DOWNLOAD_TOKEN };
const temp = mkdtempSync(join(state, "verify-"));
try {
  if (!(await download(version, join(temp, "Frontend"), reader)))
    throw Error("Remote check failed.");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
gh(["secret", "set", "T3_PUBLISH_TOKEN", "-R", github], { input: keys.PUBLISH_TOKEN });
gh(["variable", "set", "T3_RELEASE_ORIGIN", "-R", github, "--body", origin]);
writeJSON(settings, reader);
console.log("Verified private release", version, "at", origin);
