import type { APIRoute } from "astro";
import { guideMarkdown, guides } from "../../lib/guides";

export const getStaticPaths = () => guides.map((guide) => ({ params: { name: guide.name }, props: { guide } }));

export const GET: APIRoute = ({ props, site }) =>
  new Response(guideMarkdown(props.guide, site!), {
    headers: { "Content-Type": "text/markdown; charset=utf-8" },
  });
