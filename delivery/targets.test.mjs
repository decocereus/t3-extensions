// The live Worker serves v1 paths until T3_V2_FEED_READY is true, and plugins/ can hold untrusted code.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { releasePath } from "../scripts/prebuilt.mjs";
import {
  hash,
  readJSON,
  repo,
  root,
  seal,
  versionOf,
  writeJSON,
} from "../scripts/upstream-lib.mjs";
import { seal as signRelease } from "./feed.mjs";

const read = (path) => readFileSync(join(root, path), "utf8");
const pinned = versionOf(readJSON(join(root, "integration/upstream.json")).tag);
const origin = "https://releases.invalid";
const stub = `globalThis.fetch = async (url) => {
  console.error("FETCH " + url);
  return new Response(null, { status: 404 });
};`;

function targets(ready, env = {}) {
  const base = { ...process.env };
  for (const name of ["GITHUB_EVENT_NAME", "REQUESTED_VERSION", "T3_V2_FEED_READY"])
    delete base[name];
  const result = spawnSync(process.execPath, ["delivery/targets.mjs"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...base,
      NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(stub),
      T3_RELEASE_ORIGIN: origin,
      T3_PUBLISH_TOKEN: "a".repeat(64),
      ...(ready === undefined ? {} : { T3_V2_FEED_READY: ready }),
      ...env,
    },
  });
  return { ...result, requests: result.stderr.match(/(?<=FETCH )\S+/g) ?? [] };
}

test("The live origin gets no v2 lookup until the feed is marked ready", () => {
  for (const ready of [undefined, "", "false", "1"]) {
    const result = targets(ready);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [pinned]);
    assert.deepEqual(result.requests, []);
  }
  const result = targets("true");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [pinned]);
  assert.deepEqual(result.requests, [origin + releasePath(pinned) + "manifest.json"]);
  // A ready flag without an origin is a mistake, not a reason to skip the feed.
  assert.notEqual(targets("true", { T3_RELEASE_ORIGIN: "" }).status, 0);
});

test("Every workflow step that holds the publish token waits for the ready flag", () => {
  for (const name of ["frontend", "extensions"]) {
    const steps = read(`.github/workflows/${name}.yml`).split(/\n {6}- /);
    const publishers = steps.filter((step) => step.includes("secrets.T3_PUBLISH_TOKEN"));
    assert.ok(publishers.length);
    for (const step of publishers)
      assert.match(
        step,
        step.includes("node delivery/targets.mjs")
          ? /T3_V2_FEED_READY: \$\{\{ vars\.T3_V2_FEED_READY \}\}/
          : /\n {8}if: vars\.T3_V2_FEED_READY == 'true'/,
      );
  }
});

test("Actions signing and publish jobs wait for the ready flag and never read the legacy signing secret", () => {
  const jobBlock = (yaml, name) => {
    const match = yaml.match(new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z][\\w-]*:\\n|$)`));
    assert.ok(match, `Missing job ${name}`);
    return match[1];
  };
  for (const name of ["frontend", "extensions"]) {
    const yaml = read(`.github/workflows/${name}.yml`);
    assert.doesNotMatch(yaml, /secrets\.T3_RELEASE_SIGNING_KEY\b/);
    const steps = yaml.split(/\n {6}- /);
    const signers = steps.filter((step) => step.includes("T3_RELEASE_SIGNING_KEY"));
    assert.ok(signers.length, `${name}.yml should have signing steps`);
    for (const step of signers) {
      assert.match(step, /T3_RELEASE_SIGNING_KEY: \$\{\{ secrets\.T3_V2_RELEASE_SIGNING_KEY \}\}/);
      assert.match(step, /\n {8}if: vars\.T3_V2_FEED_READY == 'true'/);
    }
  }

  const frontend = read(".github/workflows/frontend.yml");
  const buildJob = jobBlock(frontend, "build");
  assert.doesNotMatch(buildJob, /T3_V2_FEED_READY/);
  const signIf = jobBlock(frontend, "sign").match(/^ {4}if: (.+)$/m)?.[1] ?? "";
  for (const clause of [
    "always()",
    "!cancelled()",
    "vars.T3_V2_FEED_READY == 'true'",
    "needs.targets.result == 'success'",
    "needs.targets.outputs.versions != '[]'",
  ])
    assert.ok(signIf.includes(clause), `frontend sign job missing ${clause}`);

  const extensions = read(".github/workflows/extensions.yml");
  const packJob = jobBlock(extensions, "pack");
  assert.doesNotMatch(packJob, /T3_V2_FEED_READY/);
  const releaseIf = jobBlock(extensions, "release").match(/^ {4}if: (.+)$/m)?.[1] ?? "";
  for (const clause of [
    "github.ref == 'refs/heads/main'",
    "github.event_name != 'pull_request'",
    "vars.T3_V2_FEED_READY == 'true'",
  ])
    assert.ok(releaseIf.includes(clause), `extensions release job missing ${clause}`);
});

test("Setup bootstraps a signed v2 release without a legacy signing secret and preserves safety checks", async (t) => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "t3-setup-")));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const dir = join(temp, "checkout");
  const home = join(temp, "home");
  const bin = join(temp, "bin");
  const state = join(temp, "state");
  const r2 = join(temp, "r2");
  for (const folder of [
    join(dir, "host/web"),
    join(dir, "dist"),
    join(dir, "delivery"),
    home,
    bin,
    state,
    r2,
  ])
    mkdirSync(folder, { recursive: true });
  cpSync(join(root, "scripts"), join(dir, "scripts"), { recursive: true });
  cpSync(join(root, "integration"), join(dir, "integration"), { recursive: true });
  for (const file of [
    "setup.mjs",
    "release.mjs",
    "host.mjs",
    "feed.mjs",
    "worker.mjs",
    "wrangler.jsonc",
  ])
    cpSync(join(root, "delivery", file), join(dir, "delivery", file));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  writeFileSync(join(dir, "host/web/Workspace.tsx"), "host");

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(
    join(dir, "integration/release-public.pem"),
    publicKey.export({ type: "spki", format: "pem" }),
  );
  const { overlayId } = await import(pathToFileURL(join(dir, "scripts/prebuilt.mjs")));
  const hostDigest = overlayId();
  const commit = "a".repeat(40);
  const pin = { repo, tag: "v" + pinned, commit };
  const build = join(temp, "build");
  mkdirSync(build);
  writeFileSync(join(build, "index.html"), "host");
  seal(build, pin, hostDigest);
  const archive = join(dir, "dist/frontend.tgz");
  execFileSync("tar", ["-czf", archive, "-C", build, "."], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  const manifest = join(dir, "dist/manifest.json");
  const envelope = signRelease(
    {
      format: 2,
      kind: "host",
      protocol: 2,
      overlay: hostDigest,
      tag: pin.tag,
      commit,
      sha256: hash(archive),
      bytes: statSync(archive).size,
    },
    privateKey,
    publicKey,
  );
  writeJSON(manifest, envelope);

  const workerOrigin = "https://t3-extensions-releases.test-acct.workers.dev";
  const accountId = "a".repeat(32);
  const ghPath = join(bin, "gh");
  writeFileSync(
    ghPath,
    `#!/bin/sh
set -eu
if [ "$1" = "api" ]; then
  case "$2" in
    repos/decocereus/t3-extensions) cat "${state}/repo.json" ;;
    repos/decocereus/t3-extensions/actions/variables) cat "${state}/variables.json" ;;
    repos/decocereus/t3-extensions/actions/secrets) cat "${state}/secrets.json" ;;
    *) echo "Unexpected gh api $2" >&2; exit 1 ;;
  esac
elif [ "$1" = "secret" ] && [ "$2" = "set" ]; then
  cat > "${state}/secret-$3.txt"
  printf '%s\\n' "$*" >> "${state}/gh-calls.log"
elif [ "$1" = "variable" ] && [ "$2" = "set" ]; then
  printf '%s\\n' "$*" >> "${state}/gh-calls.log"
else
  echo "Unexpected gh $*" >&2
  exit 1
fi
`,
  );
  chmodSync(ghPath, 0o755);

  const wranglerPath = join(bin, "wrangler");
  writeFileSync(
    wranglerPath,
    `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "${state}/wrangler-calls.log"
if [ "$1" = "deploy" ]; then
  cp "$3" "${state}/deployed-secrets.json"
  echo "Published ${workerOrigin}"
fi
`,
  );
  chmodSync(wranglerPath, 0o755);

  const preload = join(temp, "preload.mjs");
  writeFileSync(
    preload,
    `import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import worker from ${JSON.stringify(pathToFileURL(join(dir, "delivery/worker.mjs")).href)};

crypto.subtle.timingSafeEqual ??= (a, b) => timingSafeEqual(a, b);
const state = ${JSON.stringify(state)};
const r2 = ${JSON.stringify(r2)};
const digest = (name, bytes) => createHash(name).update(bytes).digest("hex");
const pathOf = (key) => join(r2, key);
const readObject = (key) => {
  const file = pathOf(key);
  if (!existsSync(file)) return null;
  const bytes = readFileSync(file);
  const etag = digest("md5", bytes);
  return { bytes, size: bytes.length, etag, httpEtag: '"' + etag + '"' };
};
const RELEASES = {
  async put(key, body, { onlyIf, sha256 } = {}) {
    const bytes = Buffer.from(await new Response(body).arrayBuffer());
    const old = readObject(key);
    if (onlyIf?.etagDoesNotMatch === "*" && old) return null;
    if (onlyIf?.etagMatches && onlyIf.etagMatches !== old?.etag) return null;
    if (sha256 && digest("sha256", bytes) !== sha256) throw Error("checksum mismatch");
    const file = pathOf(key);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
    return readObject(key);
  },
  async head(key) {
    const obj = readObject(key);
    return obj ? { size: obj.size, etag: obj.etag, httpEtag: obj.httpEtag } : null;
  },
  async get(key) {
    const obj = readObject(key);
    return obj ? { ...obj, body: new Response(obj.bytes).body } : null;
  },
};

globalThis.fetch = async (url, init = {}) => {
  const target = new URL(String(url));
  if (target.origin === "https://api.cloudflare.com") {
    const file = target.pathname.endsWith("/workers/scripts")
      ? "workers.json"
      : target.pathname.endsWith("/r2/buckets")
        ? "buckets.json"
        : null;
    if (!file) throw Error("Unexpected Cloudflare route: " + target.pathname);
    return new Response(readFileSync(join(state, file), "utf8"), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (target.origin === ${JSON.stringify(workerOrigin)}) {
    const secrets = JSON.parse(readFileSync(join(state, "deployed-secrets.json"), "utf8"));
    return worker.fetch(new Request(url, init), { RELEASES, ...secrets });
  }
  throw Error("Unexpected network request: " + url);
};
`,
  );

  function resetRemote(overrides = {}) {
    writeJSON(join(state, "repo.json"), {
      private: true,
      permissions: { admin: true },
      ...overrides.repo,
    });
    writeJSON(join(state, "variables.json"), { variables: overrides.variables ?? [] });
    writeJSON(join(state, "secrets.json"), { secrets: overrides.secrets ?? [] });
    writeJSON(join(state, "workers.json"), { success: true, result: overrides.workers ?? [] });
    writeJSON(join(state, "buckets.json"), {
      success: true,
      result: { buckets: overrides.buckets ?? [] },
    });
  }

  function runSetup() {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    return spawnSync(process.execPath, ["delivery/setup.mjs"], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...env,
        HOME: home,
        PATH: bin + delimiter + process.env.PATH,
        WRANGLER_BIN: wranglerPath,
        CLOUDFLARE_ACCOUNT_ID: accountId,
        CLOUDFLARE_API_TOKEN: "test-token",
        NODE_OPTIONS: "--import=" + pathToFileURL(preload).href,
      },
    });
  }

  // Preserved safety checks before any provisioning happens.
  resetRemote({ secrets: [{ name: "T3_PUBLISH_TOKEN" }] });
  let result = runSetup();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Check the repository release secrets first/);
  assert.equal(existsSync(join(state, "wrangler-calls.log")), false);

  resetRemote({
    variables: [{ name: "T3_RELEASE_ORIGIN", value: "https://other.workers.dev" }],
  });
  result = runSetup();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Another publisher already owns this repository/);

  resetRemote({ repo: { private: false, permissions: { admin: true } } });
  result = runSetup();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Expected the private tools repository with admin access/);

  resetRemote({ workers: [{ id: "t3-extensions-releases" }] });
  result = runSetup();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Another Worker already uses this name/);

  resetRemote({ buckets: [{ name: "t3-extensions-releases" }] });
  result = runSetup();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Another bucket already uses this name/);

  const originalArchive = readFileSync(archive);
  writeFileSync(archive, "tampered");
  resetRemote();
  result = runSetup();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Archive mismatch/);
  writeFileSync(archive, originalArchive);

  writeJSON(manifest, { ...envelope, signature: "AA==" });
  resetRemote();
  result = runSetup();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Invalid release signature/);
  writeJSON(manifest, envelope);

  // Fresh bootstrap succeeds with zero GitHub signing secrets configured.
  resetRemote({ secrets: [] });
  result = runSetup();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`Verified private release ${pinned} at ${workerOrigin}`));

  const deployed = readJSON(join(state, "deployed-secrets.json"));
  const installed = readJSON(join(home, "Library/Application Support/T3 Extensions/releases.json"));
  assert.deepEqual(installed, { origin: workerOrigin, token: deployed.DOWNLOAD_TOKEN });
  assert.equal(
    readFileSync(join(state, "secret-T3_PUBLISH_TOKEN.txt"), "utf8"),
    deployed.PUBLISH_TOKEN,
  );
  const ghCalls = readFileSync(join(state, "gh-calls.log"), "utf8");
  assert.match(ghCalls, /secret set T3_PUBLISH_TOKEN -R decocereus\/t3-extensions/);
  assert.match(
    ghCalls,
    new RegExp(`variable set T3_RELEASE_ORIGIN -R decocereus/t3-extensions --body ${workerOrigin}`),
  );
  const wranglerCalls = readFileSync(join(state, "wrangler-calls.log"), "utf8");
  assert.match(wranglerCalls, /r2 bucket create t3-extensions-releases/);
  assert.match(wranglerCalls, /deploy --secrets-file /);

  // Local safety check: refuses to overwrite an existing enrolled feed.
  result = runSetup();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /A download feed already exists on this Mac/);
});

test("npm test runs the trusted plugins and never another folder in plugins", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "t3-suite-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plugins = ["studio", "clips", "notes"].map((id) => `plugins/${id}/server`);
  for (const name of ["host", "delivery", ...plugins]) {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "a.test.mjs"), `console.log("RAN ${name}")`);
  }
  const env = { ...process.env, PATH: dirname(process.execPath) + delimiter + process.env.PATH };
  delete env.NODE_TEST_CONTEXT;
  const { scripts } = readJSON(join(root, "package.json"));
  const { stdout } = spawnSync(scripts.test, { cwd: dir, encoding: "utf8", shell: true, env });
  assert.deepEqual(stdout.match(/(?<=RAN )\S+/g)?.sort(), [
    "delivery",
    "host",
    "plugins/clips/server",
    "plugins/studio/server",
  ]);
  for (const file of ["scripts/check.mjs", "scripts/compile.mjs"])
    assert.doesNotMatch(read(file), /plugins\/\*/);
});
