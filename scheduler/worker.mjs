// Starts the Registry workflow on time, because GitHub skips most of its scheduled runs.
const WORKFLOW = "https://api.github.com/repos/decocereus/t3-extensions/actions/workflows/registry.yml/dispatches";

export default {
  async scheduled(_event, env) {
    const response = await fetch(WORKFLOW, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${env.GITHUB_TOKEN}`,
        "user-agent": "t3extensions-scheduler",
      },
      body: JSON.stringify({ ref: "main" }),
      signal: AbortSignal.timeout(30_000),
    });
    // Throwing marks the run as failed in Cloudflare's cron history.
    if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}: ${await response.text()}`);
  },
};
