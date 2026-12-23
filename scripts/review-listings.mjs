// Decides which open namespace PRs can merge. Runs from main and reads PR files only as data.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import { validateNamespace } from "../registry/validate.mjs";
import { github } from "./github.mjs";
import { fetchManifest, readBlocked, verifyManifest } from "./listings.mjs";

const MIN_ACCOUNT_DAYS = 30;

async function verifyNamespace(ns) {
  for (const itemName of ns.items) await verifyManifest(ns, itemName, await fetchManifest(ns, itemName));
}

// Returns null for PRs that don't touch the registry.
export async function reviewPull(pull, { api = github, verify = verifyNamespace, blocked = readBlocked(), now = Date.now() } = {}) {
  if (pull.draft || pull.base.ref !== "main" || !pull.user) return null;
  const files = await api(`/pulls/${pull.number}/files?per_page=100`);
  if (!files.some((file) => file.filename.startsWith("registry/namespaces/"))) return null;

  const owner = pull.user.login.toLowerCase();
  const result = { number: pull.number, sha: pull.head.sha, owner };
  if (Object.hasOwn(blocked, owner) || Object.values(blocked).includes(pull.user.id)) {
    return { ...result, status: "blocked" };
  }
  const expected = `registry/namespaces/${owner}.json`;
  const [file] = files;
  if (files.length !== 1 || file.filename !== expected || !["added", "modified"].includes(file.status)) {
    return {
      ...result,
      status: "rejected",
      message: `A listing PR from @${owner} can only add or edit ${expected}.`,
    };
  }

  // GitHub failures throw here and stop the run, so authors never see them as a failed listing.
  const blob = await api(`/git/blobs/${file.sha}`);
  const account = await api(`/users/${pull.user.login}`, { repo: false });
  try {
    const ns = JSON.parse(Buffer.from(blob.content, "base64").toString("utf8"));
    validateNamespace(ns, expected);
    if (ns.namespace !== `@${owner}`) {
      throw new Error(`${expected}: namespace "${ns.namespace}" must match "@${owner}".`);
    }
    await verify(ns);
    if (now - Date.parse(account.created_at) < MIN_ACCOUNT_DAYS * 86_400_000) {
      return { ...result, status: "manual" };
    }
    return { ...result, status: "approved", items: ns.items };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ...result, status: "rejected", message: message.slice(0, 1500) };
  }
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  const results = [];
  for (const pull of await github("/pulls?state=open&base=main&sort=created&direction=asc&per_page=100")) {
    const result = await reviewPull(pull);
    if (result) results.push(result);
  }
  console.log(JSON.stringify(results, null, 2));
  if (process.env.GITHUB_OUTPUT) {
    NodeFS.appendFileSync(process.env.GITHUB_OUTPUT, `results=${JSON.stringify(results)}\n`);
  }
}
