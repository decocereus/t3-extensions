import type { MarkdownInstance } from "astro";
import * as manual from "../guides/installation/manual.md";

type GuideFile = MarkdownInstance<{ title: string; headline: string; summary: string; description: string }>;
const files = import.meta.glob<GuideFile>("../guides/*.md", { eager: true });

const sections = [
  { title: "Getting started", pages: ["installation", "updates"] },
  { title: "Using the CLI", pages: ["cli", "registries"] },
  { title: "For authors", pages: ["publishing", "schemas"] },
];

export const groups = sections.map(({ title, pages }) => ({
  title,
  pages: pages.map((name) => {
    const slug = name === "installation" ? undefined : name;
    const file = files[`../guides/${name}.md`];
    return {
      ...file.frontmatter,
      file,
      advanced: name === "installation" ? manual : undefined,
      name,
      slug,
      href: slug ? `/docs/${slug}` : "/docs",
    };
  }),
}));

export const guides = groups.flatMap((group) => group.pages);

// Links are absolute so the Markdown still works after someone pastes it elsewhere.
export function guideMarkdown({ title, href, summary, file, advanced }: (typeof guides)[number], site: URL) {
  const url = new URL(href, site).href;
  const body = [file.rawContent(), advanced?.rawContent()].filter(Boolean).join("\n\n")
    .replace(/\]\(([#/][^)]*)\)/g, (_, link) => `](${new URL(link, url).href})`);
  return [`# ${title}`, url, summary, body.trim()].join("\n\n") + "\n";
}
