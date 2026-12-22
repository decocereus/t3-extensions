import type { APIRoute } from "astro";
import { guideMarkdown, guides } from "../lib/guides";

export const GET: APIRoute = ({ site }) =>
  new Response(guides.map((guide) => guideMarkdown(guide, site!)).join("\n"), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
