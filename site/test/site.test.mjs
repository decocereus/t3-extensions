import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { test } from "node:test";
import { installArgument } from "../src/lib/install.mjs";
import { currentVisit } from "../src/lib/visit.mjs";

const base = "https://t3extensions.com";
const dist = new URL("../dist/", import.meta.url);
const read = (path) => readFileSync(new URL(path, dist), "utf8");
const guides = ["/docs", "/docs/updates", "/docs/cli", "/docs/registries", "/docs/publishing", "/docs/schemas"];
const { listings } = JSON.parse(read("registry.json"));
const paths = ["/", "/submit", "/privacy", ...guides, ...listings.map(({ slug }) => "/" + slug)];
const pages = new Map(paths.map((path) => [path, read(path.slice(1) + (path === "/" ? "" : "/") + "index.html")]));

test("PostHog visits use timestamped UUIDv7 IDs and expire after 30 idle minutes or 24 hours", () => {
  const start = Date.now();
  const first = currentVisit(null, start);
  assert.match(first.id, /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.equal(parseInt(first.id.slice(0, 13).replace("-", ""), 16), start);
  const next = currentVisit(first, start + 29 * 60_000);
  assert.equal(next.id, first.id);
  assert.equal(currentVisit(next, start + 45 * 60_000).id, first.id);
  assert.notEqual(currentVisit(next, start + 59 * 60_000).id, first.id);
  const tomorrow = start + 24 * 60 * 60_000;
  assert.notEqual(currentVisit({ ...next, last: tomorrow - 1 }, tomorrow).id, first.id);
});

test("the installer builds a single argument for a namespace or HTTPS JSON manifest", () => {
  for (const name of ["@alice/ui", " @a-b/compact.v1 "]) {
    assert.equal(installArgument(name), name.trim());
  }
  assert.equal(installArgument("https://example.com/t3/a.json"), "https://example.com/t3/a.json");
  assert.equal(installArgument("https://example.org/a.json?x=1&y=2"), '"https://example.org/a.json?x=1&y=2"');
  for (const value of [
    "", "@owner", "@me/../a", "@me/ui extra", "@me/ui;echo", "http://example.org/a.json",
    "https://user:password@example.org/a.json", "https://example.org/a.zip",
    "https://example.org/a.json?x=$(echo)", "https://example.org/a.json\nother",
  ]) {
    assert.equal(installArgument(value), null, value);
  }
});

test("public pages have matching canonicals, sitemap entries, share metadata, and JSON-LD", () => {
  const sitemap = new Set([...read("sitemap-0.xml").matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]));
  const titles = new Set();
  for (const [path, html] of pages) {
    const canonical = base + path;
    assert.ok(sitemap.has(canonical), canonical);
    assert.ok(html.includes(`rel="canonical" href="${canonical}"`), path);
    assert.ok(html.includes(`property="og:url" content="${canonical}"`), path);
    assert.ok(html.includes(`property="og:image" content="${base}/og.png"`), path);
    assert.match(html, /<meta name="description" content="[^"]+"/);
    assert.equal(html.match(/<h1[ >]/g)?.length, 1, path);
    const title = html.match(/<title>([^<]+)<\/title>/)?.[1];
    assert.ok(title && !titles.has(title), path);
    titles.add(title);
    const structured = JSON.parse(html.match(/<script type="application\/ld\+json">(.+?)<\/script>/)?.[1]);
    const page = structured["@graph"].find((entry) => entry.url === canonical && entry["@type"] !== "WebSite");
    assert.ok(page?.name, path);
    if (guides.includes(path)) {
      assert.equal(page.mainEntity["@type"], "TechArticle");
      assert.equal(page.breadcrumb.itemListElement.at(-1).item, canonical);
    }
  }
  const png = readFileSync(new URL("og.png", dist));
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630]);
  assert.match(read("404.html"), /name="robots" content="noindex"/);
  assert.ok(!sitemap.has(base + "/404"));
});

test("every page loads PostHog and the privacy page says so", () => {
  for (const [path, html] of pages) {
    assert.match(html, /name="posthog" content="phc_\w+" data-host="https:\/\/eu\.i\.posthog\.com"/, path);
  }
  assert.ok(pages.get("/privacy").includes("we use PostHog"));
});

test("internal page links, fragments, and assets resolve in the static build", () => {
  for (const [path, html] of pages) {
    for (const [, link] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
      const url = new URL(link, base + path);
      if (url.origin !== base) continue;
      const target = pages.get(url.pathname);
      if (target && url.hash) {
        assert.ok(target.includes(`id="${url.hash.slice(1)}"`), `${path} links to missing ${link}`);
      } else {
        assert.ok(target || existsSync(new URL(url.pathname.slice(1), dist)), `${path} links to missing ${link}`);
      }
    }
  }
});

test("the agent index links to each guide and full text includes the same headings", () => {
  const index = read("llms.txt");
  const full = read("llms-full.txt");
  assert.ok(index.includes(base + "/llms-full.txt"));
  for (const path of guides) {
    assert.ok(index.includes(`(${base}${path})`), path);
    assert.ok(full.includes(`\n${base}${path}\n`), path);
    for (const [, heading] of pages.get(path).matchAll(/<h2 id="[^"]+">([^<]+)<\/h2>/g)) {
      assert.ok(full.includes("## " + heading.replaceAll("&amp;", "&")), heading);
    }
  }
  assert.doesNotMatch(full, /\]\([/#]/);
  for (const path of guides) {
    const markdown = pages.get(path).match(/rel="alternate" type="text\/markdown" href="\/([^"]+)"/)[1];
    assert.ok(full.includes(read(markdown)), markdown);
  }
});
