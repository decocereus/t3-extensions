// Keeps one open issue per broken listing and closes it once the listing works again.
import * as NodeURL from "node:url";
import { codeBlock, github } from "./github.mjs";

const marker = (ref) => `<!-- t3extensions-listing ${ref} -->`;

function issueBody({ ref, message }) {
  return [
    marker(ref),
    `${ref.split("/")[0]}, your listing at https://t3extensions.com/${ref.slice(1)} failed its latest check:`,
    "",
    codeBlock(message),
    "",
    "The directory keeps showing the last version that passed. People may not be able to install the frontend until this is fixed.",
    "",
    "Fix it in your own repository. The checks run about every 30 minutes and close this issue once the listing passes.",
  ].join("\n");
}

export async function applyReport({ listed, failed }, api = github) {
  const issues = await api("/issues?state=open&creator=github-actions%5Bbot%5D&per_page=100");
  const open = issues.filter(
    (issue) => issue.user?.login === "github-actions[bot]" && issue.body?.startsWith("<!-- t3extensions-listing "),
  );

  for (const failure of failed) {
    if (failure.temporary) continue;
    const body = issueBody(failure);
    const issue = open.find((item) => item.body.startsWith(marker(failure.ref)));
    if (!issue) {
      await api("/issues", { method: "POST", body: { title: `Listing problem: ${failure.ref}`, body } });
    } else if (issue.body !== body) {
      await api(`/issues/${issue.number}`, { method: "PATCH", body: { body } });
    }
  }

  for (const issue of open) {
    if (failed.some(({ ref }) => issue.body.startsWith(marker(ref)))) continue;
    const stillListed = listed.some((ref) => issue.body.startsWith(marker(ref)));
    const body = stillListed ? "This listing passes its checks again." : "This listing was removed from the directory.";
    await api(`/issues/${issue.number}/comments`, { method: "POST", body: { body } });
    await api(`/issues/${issue.number}`, { method: "PATCH", body: { state: "closed" } });
  }
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  await applyReport(JSON.parse(process.env.RESULTS));
}
