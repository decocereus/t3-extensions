import { createHash } from "node:crypto";
import { guides } from "./guides";
import { registry } from "./registry";

export interface ShareCard {
  headline: string;
  action: string;
  guide?: boolean;
  screenshots?: string[];
}

const home: ShareCard = { headline: "Make T3 Code\nyours.", action: "Browse frontends" };
export const cards = new Map<string, ShareCard>([
  ["/", home],
  ["/submit", { headline: "Share your\nT3 Code frontend", action: "Get started" }],
  ["/privacy", { headline: "Privacy at\nt3extensions", action: "Read the policy", guide: true }],
]);

for (const { href, headline } of guides) {
  cards.set(href, { headline, action: href === "/docs" ? "Get started" : "Read the guide", guide: true });
}

for (const item of registry.listings) {
  // The card uses the Latin subset of Inter. Keep the full author title in page metadata.
  const title = item.title.replace(/\s+/g, " ").trim();
  const name = /^[\x20-\x7e\u00c0-\u00ff\u2010-\u2026]{1,24}$/.test(title) ? title : item.ref;
  cards.set(`/${item.slug}`, {
    headline: `${name.length <= 24 ? name : "Custom frontend"}\nfor T3 Code`,
    action: item.install.type === "llms" ? "View setup guide" : "Install frontend",
    // Only use local screenshots from the registry build or curated collection.
    screenshots: item.screenshots.map(({ src }) => src)
      .filter((src) => /^\/listing-images\/[\da-f]{64}\.(webp|jpg)$/.test(src)
        || (item.curated && /^\/previews\/[a-z0-9-]+\.png$/.test(src))).slice(0, 2),
  });
}

export function shareImage(path: string, site: URL) {
  const card = cards.get(path) ?? home;
  const heading = card.headline.replace("\n", " ");
  const art = card.screenshots?.length ? "Frontend preview" : card.guide ? "A guide and terminal" : "Three T3 Code windows";
  const version = createHash("sha256").update(JSON.stringify(card)).digest("hex").slice(0, 10);
  const route = card === home ? "" : path;
  return {
    url: new URL(`${route}/og.png?v=${version}`, site).href,
    alt: `${art} beside “${heading}” and “${card.action}” on t3extensions.com.`,
  };
}

// Keep full author copy on the page. Only shorten it for compact social previews.
export function previewText(value: string, limit: number) {
  const text = value.replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  // Leave room for the ellipsis without splitting a composed character or emoji.
  const segments = new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text);
  const end = segments.containing(limit - 1)!.index;
  const prefix = text.slice(0, end);
  const wholeWords = /\s/.test(text[end]) ? prefix : prefix.replace(/\s+\S*$/, "");
  return (wholeWords.trimEnd() || prefix) + "…";
}
