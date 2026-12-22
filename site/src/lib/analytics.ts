import { currentVisit } from "./visit.mjs";

// Only send the public route and a fixed action name. Inputs can contain private manifest URLs.
const actions = new Set([
  "github_star_clicked",
  "agent_prompt_copied",
  "install_command_copied",
  "command_copied",
  "namespace_json_copied",
  "docs_page_copied",
]);

function createVisitTracker() {
  const key = "t3extensions-visit";
  let visit: ReturnType<typeof currentVisit> | undefined;
  return () => {
    try {
      const stored = sessionStorage.getItem(key);
      if (stored) visit = JSON.parse(stored);
    } catch {
      // Storage may be blocked or contain invalid JSON.
    }
    const next = currentVisit(visit, Date.now());
    visit = next;
    try {
      sessionStorage.setItem(key, JSON.stringify(visit));
    } catch {
      // Fall back to the in-memory visit on this page.
    }
    return next.id;
  };
}

// Report the referring site and campaign tags, never the full referring URL.
function trafficSource() {
  const source: Record<string, string> = { $referrer: "$direct", $referring_domain: "$direct" };
  if (document.referrer) {
    const { origin, host } = new URL(document.referrer);
    source.$referrer = origin;
    source.$referring_domain = host;
  }
  const query = new URLSearchParams(location.search);
  for (const key of ["utm_source", "utm_medium", "utm_campaign"]) {
    const value = query.get(key);
    if (value && /^[\w.-]{1,64}$/.test(value)) source[key] = value;
  }
  return source;
}

export function startAnalytics(token: string, host: string) {
  const privacy = navigator as Navigator & { globalPrivacyControl?: boolean };
  if (location.hostname !== "t3extensions.com" || privacy.globalPrivacyControl || navigator.doNotTrack === "1") return;

  const page = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (!page || !crypto.getRandomValues) return;
  const url = new URL(page.href);
  const visitId = createVisitTracker();

  function track(event: string, extra: Record<string, string> = {}) {
    const id = visitId();
    const properties = {
      $process_person_profile: false,
      $geoip_disable: true,
      $session_id: id,
      $host: url.host,
      $pathname: url.pathname,
      $current_url: url.href,
      $device_type: matchMedia("(max-width: 767px)").matches ? "Mobile" : "Desktop",
      ...extra,
    };
    void fetch(`${host}/i/v0/e/`, {
      method: "POST",
      body: JSON.stringify({ api_key: token, distinct_id: id, event, properties }),
      headers: { "Content-Type": "application/json" },
      keepalive: true,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    }).catch(() => {}); // Blockers and network failures must never interrupt the site.
  }

  track("$pageview", trafficSource());
  document.addEventListener("click", (event) => {
    const name = event.target instanceof Element && event.target.closest<HTMLElement>("[data-event]")?.dataset.event;
    if (name && actions.has(name)) track(name);
  });
  document.addEventListener("copied", (event) => {
    const name = event.target instanceof HTMLElement && event.target.dataset.copyEvent;
    if (name && actions.has(name)) track(name);
  });
}
