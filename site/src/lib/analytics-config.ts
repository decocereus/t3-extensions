// PostHog project tokens are public and only accept events. The project also receives other sites,
// so filter reports by $host = t3extensions.com.
export const posthog = import.meta.env.PROD
  ? { token: "phc_AXQxCEzwcGikNvLHnbGBBLwNsS2unQDwqUKwpgFvpQok", host: "https://eu.i.posthog.com" }
  : null;
