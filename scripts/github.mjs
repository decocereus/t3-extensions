const repository = process.env.GITHUB_REPOSITORY ?? "decocereus/t3-extensions";

// Author-controlled text goes in a code block so it can't mention people or add formatting.
export function codeBlock(text) {
  return `\`\`\`text\n${text.replaceAll("`", "'")}\n\`\`\``;
}

export async function github(path, { method = "GET", body, repo = true } = {}) {
  const url = `https://api.github.com${repo ? `/repos/${repository}` : ""}${path}`;
  const response = await fetch(url, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "t3extensions-registry",
      ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`GitHub ${method} ${path} failed with HTTP ${response.status}: ${await response.text()}`);
  }
  return response.json();
}
