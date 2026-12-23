// Merges the PRs review-listings.mjs approved and keeps one status comment on each PR.
import * as NodeURL from "node:url";
import { codeBlock, github } from "./github.mjs";

const MARKER = "<!-- t3extensions-registry -->";

export function statusComment(result) {
  if (result.status === "approved") {
    const links = result.items.map((name) => `- https://t3extensions.com/${result.owner}/${name}`);
    return [
      MARKER,
      "Your listing passed the checks and has been merged. It will be live in a few minutes:",
      "",
      ...links,
      "",
      "To release an update, push the new manifest to your repository. The directory checks for changes about every 30 minutes, so you don't need another pull request.",
    ].join("\n");
  }
  if (result.status === "manual") {
    return `${MARKER}\nYour listing passed the checks. New GitHub accounts are reviewed by hand, so a maintainer will merge this one.`;
  }
  if (result.status === "blocked") {
    return `${MARKER}\nThis account can't add listings automatically, so a maintainer needs to look at this pull request.`;
  }
  return [
    MARKER,
    "This listing didn't pass the checks:",
    "",
    codeBlock(result.message),
    "",
    "Once you fix it, the checks run again within about 30 minutes. If the problem is in your own repository, you don't need to update this pull request.",
  ].join("\n");
}

export async function applyResult(result, api = github) {
  if (result.status === "approved") {
    // `sha` makes GitHub refuse the merge if the author pushed after the review.
    await api(`/pulls/${result.number}/merge`, {
      method: "PUT",
      body: {
        sha: result.sha,
        merge_method: "squash",
        commit_title: `List @${result.owner} (#${result.number})`,
        commit_message: "",
      },
    });
  }
  const body = statusComment(result);
  const comments = await api(`/issues/${result.number}/comments?per_page=100`);
  const previous = comments.find(
    (comment) => comment.user?.login === "github-actions[bot]" && comment.body.startsWith(MARKER),
  );
  if (previous?.body === body) return;
  if (previous) await api(`/issues/comments/${previous.id}`, { method: "PATCH", body: { body } });
  else await api(`/issues/${result.number}/comments`, { method: "POST", body: { body } });
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  for (const result of JSON.parse(process.env.RESULTS)) {
    try {
      await applyResult(result);
      console.log(`#${result.number}: ${result.status}`);
    } catch (error) {
      console.error(`#${result.number}: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }
}
