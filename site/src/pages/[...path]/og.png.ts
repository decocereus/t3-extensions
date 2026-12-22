import { readFileSync } from "node:fs";
import { Renderer, type Node } from "@takumi-rs/core";
import type { APIRoute } from "astro";
import { imageMetadata } from "astro/assets/utils";
import windows from "../../art/frontends.svg?raw";
import guide from "../../art/guide.svg?raw";
import { cards, type ShareCard } from "../../lib/share";

export function getStaticPaths() {
  return Array.from(cards, ([path, card]) => ({
    params: { path: path.slice(1) || undefined },
    props: { card },
  }));
}

const renderer = new Renderer();
const font = import.meta.resolve("@fontsource-variable/inter/files/inter-latin-wght-normal.woff2");
const ready = renderer.registerFont({ name: "Inter", data: readFileSync(new URL(font)) });
const logo = Buffer.from(readFileSync("public/logo.svg", "utf8").replaceAll("#171717", "#fafafa"));
const arrow = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"
  stroke="#141414" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
  <path d="M7 17 17 7M7 7h10v10"/></svg>`);

async function artwork(card: ShareCard): Promise<Node[]> {
  const screenshots = [];
  for (const src of card.screenshots ?? []) {
    try {
      const bytes = readFileSync(`public${src}`);
      const { width, height, format } = await imageMetadata(bytes);
      if (!["webp", "jpg", "jpeg", "png"].includes(format) || width * height > 20_000_000) continue;
      // A valid header doesn't guarantee that the renderer can decode a submitted image.
      if ((await renderer.measure({ type: "image", src: bytes })).width) screenshots.push(bytes);
    } catch {
      // A missing or damaged screenshot should not take the listing offline.
    }
  }
  if (!screenshots.length) {
    return [{
      type: "image",
      src: Buffer.from(card.guide ? guide : windows),
      style: { position: "absolute", left: 605, top: 87, width: 560, height: 460 },
    }];
  }
  return screenshots.map((src, index): Node => ({
    type: "image",
    src,
    style: {
      position: "absolute", width: 482, height: 302, objectFit: "cover", borderRadius: 17,
      left: index ? 658 : 615, top: index ? 134 : 172,
      transform: index ? "rotate(8deg)" : "rotate(-4deg)",
      border: "1px solid #ffffff30", boxShadow: "0 24px 50px #000a",
    },
  })).reverse();
}

function template(card: ShareCard, art: Node[]): Node {
  return {
    type: "container",
    style: {
      width: 1200, height: 630, fontFamily: "Inter", color: "#fafafa", backgroundColor: "#09090a",
      backgroundImage: "radial-gradient(ellipse 430px 360px at 78% 52%, #243251 0%, #09090a 100%)",
    },
    children: [
      {
        type: "container",
        style: {
          position: "absolute", left: 74, top: 62, display: "flex", alignItems: "center", gap: 13,
          fontSize: 30, fontWeight: 620, letterSpacing: "-0.04em", lineHeight: 1.25,
        },
        children: [
          { type: "image", src: logo, width: 32, height: 32 },
          { type: "text", text: "t3extensions.com" },
        ],
      },
      ...art,
      {
        type: "container",
        style: {
          position: "absolute", left: 70, top: 158, width: 524, height: 260, display: "flex", alignItems: "center",
          fontSize: 80, fontWeight: 605, letterSpacing: "-0.053em", lineHeight: 1.065,
        },
        children: [{
          type: "container",
          style: { width: 524, whiteSpace: "pre", textFit: "shrink" },
          children: [{ type: "text", text: card.headline }],
        }],
      },
      {
        type: "container",
        style: {
          position: "absolute", left: 74, top: 478, display: "flex", alignItems: "center", gap: 16,
          backgroundColor: "#fafafa", color: "#0b0b0c", padding: "16px 25px", borderRadius: 14,
          fontSize: 30, fontWeight: 560, letterSpacing: "-0.035em", lineHeight: 1.25,
        },
        children: [
          { type: "text", text: card.action },
          { type: "image", src: arrow, width: 31, height: 31 },
        ],
      },
    ],
  };
}

export const GET: APIRoute<{ card: ShareCard }> = async ({ props: { card } }) => {
  await ready;
  const png = await renderer.render(template(card, await artwork(card)), { width: 1200, height: 630 });
  return new Response(png, { headers: { "Content-Type": "image/png" } });
};
