import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { test } from "node:test";
import { createAvatarLoader } from "../src/lib/avatar.mjs";
import { installArgument } from "../src/lib/install.mjs";
import { currentVisit } from "../src/lib/visit.mjs";

const base = "https://t3extensions.com";
const dist = new URL("../dist/", import.meta.url);
const read = (path) => readFileSync(new URL(path, dist), "utf8");
const guides = ["/docs", "/docs/updates", "/docs/cli", "/docs/registries", "/docs/publishing", "/docs/schemas"];
const { listings } = JSON.parse(read("registry.json"));
const paths = ["/", "/submit", "/privacy", ...guides, ...listings.map(({ slug }) => "/" + slug)];
const pages = new Map(paths.map((path) => [path, read(path.slice(1) + (path === "/" ? "" : "/") + "index.html")]));

function decodeText(html) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return html.replace(/&(amp|lt|gt|quot|apos|#\d+);/g, (_, key) => named[key] ?? String.fromCodePoint(Number(key.slice(1))));
}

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

test("the homepage and guide copy the same setup prompt without choosing a frontend", () => {
  const hero = pages.get("/").match(/<section class="intro"[^>]*>([\s\S]*?)<\/section>/)[1];
  const guide = read("docs/installation.md");
  const prompt = guide.match(/`{3}text\n([^\n]+)\n`{3}/)[1];
  assert.ok(prompt.includes(base + "/setup.md"));
  assert.ok(existsSync(new URL("setup.md", dist)));
  for (const page of [hero, pages.get("/docs")]) {
    assert.ok(page.includes(`data-copy="${prompt}"`));
    assert.match(page, /aria-label="Copy for your agent"/);
  }
  assert.match(hero, /data-copy="npm install -g t3extensions"/);
  assert.doesNotMatch(hero, /<input|@decocereus\/focus/);
});

test("installation keeps agent and connection instructions visible and manual setup expandable", () => {
  const guide = pages.get("/docs");
  const manual = guide.match(/<details[^>]*id="advanced"[^>]*>[\s\S]*?<\/details>/)[0];
  const intro = guide.slice(0, guide.indexOf(manual));
  assert.match(intro, /id="install-with-an-agent"[\s\S]*id="connect-t3-code"/);
  assert.doesNotMatch(manual, /^<details[^>]*\bopen\b/);
  for (const id of ["before-you-start", "install-with-the-cli", "install"]) {
    assert.ok(manual.includes(`id="${id}"`), id);
  }
  for (const command of ["npx t3extensions info @owner/name", "npx t3extensions install @owner/name", "npx t3extensions path"]) {
    assert.ok(manual.includes(command));
    assert.ok(read("docs/installation.md").includes(command));
  }
});

test("listing setup targets the selected frontend and keeps terminal commands optional", () => {
  for (const item of listings) {
    const page = pages.get("/" + item.slug);
    const side = page.match(/<aside\b[^>]*>([\s\S]*?)<\/aside>/)[1];
    const prompt = decodeText(side.match(/data-copy="([^"]+)" data-copy-event="agent_prompt_copied"/)[1]);
    assert.ok(prompt.includes(item.ref));
    assert.match(prompt, /ask before installing/);
    assert.match(side, /aria-label="Copy for your agent"/);
    assert.doesNotMatch(side, /<dl\b/);
    assert.ok(decodeText(side).includes(`href="${item.repo}"`));
    if (item.install.type === "llms") {
      assert.ok(prompt.includes(item.install.url));
      assert.doesNotMatch(side, /install_command_copied/);
    } else {
      assert.ok(prompt.includes(`${base}/${item.slug}/llms.txt`));
      assert.ok(existsSync(new URL(item.slug + "/llms.txt", dist)));
      const manual = side.match(/<details class="terminal-install"[^>]*>[\s\S]*?<\/details>/)[0];
      assert.doesNotMatch(manual, /^<details[^>]*\bopen\b/);
      assert.ok(manual.includes(`data-copy="npx t3extensions install ${item.ref}"`));
      assert.match(manual, /href="\/docs#connect-t3-code"/);
    }
  }
});

test("curated listings credit creators and link to their work without registering their names", () => {
  const namespace = "@t3-curated";
  const curated = listings.filter((item) => item.namespace === namespace);
  assert.ok(curated.length);
  assert.equal(JSON.parse(read("r/registries.json"))[namespace], undefined);
  const index = read("llms.txt");
  for (const item of curated) {
    const html = pages.get("/" + item.slug);
    const guide = read(item.slug + "/llms.txt");
    assert.equal(item.ref, `${namespace}/${item.name}`);
    assert.match(html, /Curated by t3extensions/);
    assert.ok(pages.get("/").includes(item.author.twitter));
    assert.ok(index.includes(`by ${item.author.name} (${item.ref}`));
    for (const url of [item.author.url, item.homepage, item.repo, item.curated.licenseUrl]) {
      assert.ok(html.includes(`href="${url}"`), url);
      assert.ok(guide.includes(url), url);
    }
    assert.ok(html.includes(`href="https://x.com/${item.author.twitter.slice(1)}"`));
    if (item.screenshots.length) {
      assert.ok(read("THIRD-PARTY-NOTICES.txt").includes(item.repo));
    } else {
      assert.match(html, /Illustration by t3extensions/);
      assert.ok(html.includes(`src="/previews/${item.name}.svg"`));
    }
    if (item.install.type === "llms") {
      assert.ok(guide.includes(item.install.url));
      assert.doesNotMatch(guide, /t3extensions@latest install/);
    } else {
      for (const { sha256 } of [item.install, ...Object.values(item.install.builds ?? {})]) {
        assert.ok(guide.includes(sha256), item.ref);
      }
    }
  }
});

test("listing copy follows the author manifest and publishing guides expose the About flag", () => {
  for (const path of ["publish.md", "docs/publishing.md", "submit/index.html"]) {
    assert.match(read(path), /--description/);
  }
  for (const item of listings) {
    const html = pages.get("/" + item.slug);
    const graph = JSON.parse(html.match(/<script type="application\/ld\+json">(.+?)<\/script>/)[1])["@graph"];
    assert.equal(graph.find((entry) => entry.mainEntity).mainEntity.description, item.description);
    const text = item.description.trim();
    if (text === item.tagline || text === `${item.tagline} Built for T3 Code ${item.t3Versions[0]}.`) {
      assert.doesNotMatch(html, /<h2>About /);
    } else {
      const about = html.match(/<h2>About [\s\S]*?<p class="note">([\s\S]*?)<\/p>/)[1];
      assert.equal(decodeText(about), text);
    }
  }
});

test("author photos prefer the listed profile, fall back to X and never fetch arbitrary author URLs", async () => {
  const author = { name: "Alice", url: "https://github.com/alice/", handle: "@alice", twitter: "@alice_ui" };
  const requests = [];
  const image = () => new Response("photo", { headers: { "content-type": "image/jpeg" } });
  const load = createAvatarLoader(async (url, options) => {
    requests.push(url);
    assert.equal(options.redirect, "error");
    return requests.length === 1 ? new Response(null, { status: 404 }) : image();
  });
  const photos = await Promise.all([load(author), load({ ...author, name: "Alice Smith" })]);
  assert.deepEqual(photos, ["data:image/jpeg;base64,cGhvdG8=", "data:image/jpeg;base64,cGhvdG8="]);
  assert.deepEqual(requests, ["https://avatars.githubusercontent.com/alice?s=96", "https://unavatar.io/x/alice_ui?fallback=false"]);
  for (const [url, expected] of [
    ["https://x.com/alice_dev", "https://unavatar.io/x/alice_dev?fallback=false"],
    ["https://github.com.example.org/alice", "https://avatars.githubusercontent.com/alice?s=96"],
    ["https://example.com/alice.png", "https://avatars.githubusercontent.com/alice?s=96"],
  ]) {
    const calls = [];
    const avatar = createAvatarLoader(async (src) => { calls.push(src); return image(); });
    await avatar({ ...author, url, twitter: undefined });
    assert.deepEqual(calls, [expected]);
  }
});

test("missing, slow and non-image profiles leave initials available", async () => {
  const author = { name: "Alice", handle: "@alice" };
  for (const request of [
    async () => { throw new Error("network unavailable"); },
    async () => new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }),
    async () => new Response(new Uint8Array(150000), { headers: { "content-type": "image/jpeg" } }),
    async () => new Response(null, { headers: { "content-type": "image/png" } }),
  ]) {
    assert.equal(await createAvatarLoader(request)(author), null);
  }
});

test("the project star links stay distinct from the creator's social profiles", () => {
  const home = pages.get("/");
  const footer = home.match(/<footer>([\s\S]*?)<\/footer>/)[1];
  assert.match(footer, /href="https:\/\/x\.com\/decocereus"/);
  assert.match(footer, /href="https:\/\/github\.com\/decocereus"/);
  assert.match(footer, /href="\/privacy"/);
  for (const area of [home.match(/<header>([\s\S]*?)<\/header>/)[1], footer]) {
    const starLink = area.match(/<a [^>]*data-event="github_star_clicked"[^>]*>/)[0];
    assert.ok(starLink.includes('href="https://github.com/decocereus/t3-extensions"'));
  }
});

function meta(html, key) {
  const tags = [...html.matchAll(/<meta (?:name|property)="([^"]+)" content="([^"]*)"/g)]
    .filter(([, name]) => name === key);
  assert.equal(tags.length, 1, key);
  return decodeText(tags[0][2]);
}

test("public pages have unique search titles, matching canonicals, sitemap entries, and JSON-LD", () => {
  const sitemap = new Set([...read("sitemap-0.xml").matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]));
  const titles = new Set();
  assert.match(read("robots.txt"), /Sitemap: https:\/\/t3extensions\.com\/sitemap-index\.xml/);
  assert.ok(read("sitemap-index.xml").includes(`<loc>${base}/sitemap-0.xml</loc>`));
  assert.equal(sitemap.size, pages.size);
  for (const [path, html] of pages) {
    const canonical = base + path;
    assert.ok(sitemap.has(canonical), canonical);
    assert.ok(html.includes(`rel="canonical" href="${canonical}"`), path);
    assert.equal(meta(html, "robots"), "max-image-preview:large");
    const description = meta(html, "description");
    assert.ok(description.trim(), path);
    assert.equal(html.match(/<h1[ >]/g)?.length, 1, path);
    const title = decodeText(html.match(/<title>([^<]+)<\/title>/)[1]);
    assert.ok(title && !titles.has(title), path);
    titles.add(title);
    const structured = JSON.parse(html.match(/<script type="application\/ld\+json">(.+?)<\/script>/)?.[1]);
    const page = structured["@graph"].find((entry) => entry.url === canonical && entry["@type"] !== "WebSite");
    assert.ok(page?.name, path);
    assert.equal(page.description, description, path);
    assert.equal(page.primaryImageOfPage.url, meta(html, "og:image"), path);
    if (guides.includes(path)) {
      assert.equal(page.mainEntity["@type"], "TechArticle");
      assert.ok(title.startsWith(page.mainEntity.headline), path);
    }
    if (guides.includes(path) || listings.some((item) => path === "/" + item.slug)) {
      assert.equal(page.breadcrumb.itemListElement.at(-1).item, canonical);
    }
  }
  assert.match(read("404.html"), /name="robots" content="noindex"/);
  assert.ok(!sitemap.has(base + "/404"));
});

test("Open Graph and X share a short description and a real 1200 × 630 PNG for each page", () => {
  const images = new Set();
  for (const [path, html] of pages) {
    assert.equal(meta(html, "og:url"), base + path, path);
    assert.equal(meta(html, "og:type"), guides.includes(path) ? "article" : "website");
    assert.equal(meta(html, "twitter:card"), "summary_large_image");
    for (const field of ["title", "description", "image", "image:alt"]) {
      const value = meta(html, `og:${field}`);
      assert.ok(value.trim(), path);
      assert.equal(meta(html, `twitter:${field}`), value, path);
    }
    assert.ok(meta(html, "og:title").length <= 60, path);
    assert.ok(meta(html, "og:description").length <= 125, path);
    assert.equal(meta(html, "og:image:type"), "image/png");
    assert.equal(meta(html, "og:image:width"), "1200");
    assert.equal(meta(html, "og:image:height"), "630");
    const image = new URL(meta(html, "og:image"));
    assert.equal(image.origin, base);
    assert.ok(!images.has(image.pathname), path);
    images.add(image.pathname);
    const png = readFileSync(new URL(image.pathname.slice(1), dist));
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", path);
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [1200, 630], path);
  }
  assert.match(meta(pages.get("/"), "og:image:alt"), /Browse frontends/);
  assert.match(meta(pages.get("/docs"), "og:image:alt"), /Get started/);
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
