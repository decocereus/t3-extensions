const NAMESPACE = /^@[a-z0-9][a-z0-9-]{0,38}$/;
const ITEM_NAME = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const HASH = /^[a-f0-9]{64}$/;
const SCREENSHOT = /^data:image\/(webp|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;
export const CURATED_NAMESPACE = "@t3-curated";

function https(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function text(value, min, max) {
  return typeof value === "string" && value.trim().length >= min && value.length <= max;
}

export function resolveNamespaceUrl(template, name) {
  return template.replaceAll("{name}", encodeURIComponent(name));
}

export function validateNamespace(raw, file) {
  function check(valid, message) {
    if (!valid) throw new Error(`${file}: ${message}`);
  }
  check(raw && typeof raw === "object" && !Array.isArray(raw), "Expected a namespace object.");
  check(
    typeof raw.namespace === "string" && NAMESPACE.test(raw.namespace),
    "Invalid namespace (expected @github-username).",
  );
  check(raw.namespace !== CURATED_NAMESPACE, "This name is reserved for the curated index.");
  check(
    typeof raw.url === "string" &&
      raw.url.includes("{name}") &&
      https(resolveNamespaceUrl(raw.url, "example")) &&
      raw.url.endsWith(".json"),
    "url must be an HTTPS template containing {name} and ending in .json.",
  );
  check(!raw.homepage || https(raw.homepage), "Invalid homepage URL.");
  check(
    Array.isArray(raw.items) && raw.items.length >= 1 && raw.items.length <= 32,
    "items must list 1 to 32 frontend names.",
  );
  const seen = new Set();
  for (const item of raw.items) {
    check(typeof item === "string" && ITEM_NAME.test(item), `Invalid item name "${item}".`);
    check(!seen.has(item), `Duplicate item name "${item}".`);
    seen.add(item);
  }
}

export function validateFrontendManifest(raw, source, { owner, submission = false } = {}) {
  function check(valid, message) {
    if (!valid) throw new Error(`${source}: ${message}`);
  }

  check(raw && typeof raw === "object" && !Array.isArray(raw), "Expected a frontend manifest.");
  check(typeof raw.name === "string" && ITEM_NAME.test(raw.name), "Invalid frontend name.");
  check(text(raw.title, 1, 64), "Add a title of up to 64 characters.");
  check(text(raw.tagline, 4, 140), "Use 4–140 characters for the tagline.");
  check(text(raw.description, 10, 2000), "Use 10–2,000 characters for the description.");
  check(text(raw.author?.name, 1, 64) && text(raw.author.handle, 1, 64), "Add creator credit.");
  check(
    !raw.author.twitter || /^@[A-Za-z0-9_]{1,15}$/.test(raw.author.twitter),
    "Invalid X handle.",
  );
  check(!raw.author.url || https(raw.author.url), "Invalid author URL.");
  check(https(raw.repo), "Enter an HTTPS source repository.");
  check(!raw.homepage || https(raw.homepage), "Invalid homepage URL.");
  check(
    Array.isArray(raw.t3Versions) &&
      raw.t3Versions.length > 0 &&
      raw.t3Versions.every((v) => text(v, 1, 100)),
    "Enter at least one tested T3 Code version.",
  );
  check(
    Array.isArray(raw.tags) &&
      raw.tags.length > 0 &&
      raw.tags.length <= 8 &&
      raw.tags.every((tag) => /^[a-z0-9][a-z0-9-]{0,23}$/.test(tag)),
    "Invalid tags.",
  );
  if (raw.highlights !== undefined) {
    check(
      Array.isArray(raw.highlights) && raw.highlights.length <= 6 && raw.highlights.every((line) => text(line, 3, 140)),
      "Use up to six highlights of 3–140 characters each.",
    );
  }

  const install = raw.install;
  check(install && ["url", "github-release", "llms"].includes(install.type), "Invalid install type.");
  check(https(install.url), "Enter an HTTPS release URL.");
  if (install.type !== "llms") {
    check(
      typeof install.sha256 === "string" && HASH.test(install.sha256),
      "Enter the release SHA-256.",
    );
    if (submission) {
      check(
        /\.(zip|tgz|tar\.gz)$/i.test(new URL(install.url).pathname),
        "Link directly to a .zip or .tar.gz release archive.",
      );
    }
  }
  if (install.builds !== undefined) {
    check(
      install.builds && typeof install.builds === "object" && !Array.isArray(install.builds),
      "Invalid builds map.",
    );
    const entries = Object.entries(install.builds);
    check(entries.length <= 32, "At most 32 per-version builds are allowed.");
    for (const [ver, entry] of entries) {
      check(text(ver, 1, 100), "Invalid version key in install.builds.");
      check(entry && typeof entry === "object" && !Array.isArray(entry), "Invalid build entry.");
      check(https(entry.url), `Invalid HTTPS URL for build ${ver}.`);
      check(
        typeof entry.sha256 === "string" && HASH.test(entry.sha256),
        `Invalid SHA-256 for build ${ver}.`,
      );
      if (submission) {
        check(
          /\.(zip|tgz|tar\.gz)$/i.test(new URL(entry.url).pathname),
          `Build ${ver} must link directly to a release archive.`,
        );
      }
    }
  }

  check(/^\d{4}-\d{2}-\d{2}$/.test(raw.updatedAt), "Invalid update date (YYYY-MM-DD).");
  const screenshots = raw.screenshots ?? [];
  check(Array.isArray(screenshots) && screenshots.length <= 4, "Use up to four screenshots.");
  for (const image of screenshots) {
    check(text(image?.alt, 1, 250), "Describe each screenshot.");
    check(
      https(image.src) ||
        (typeof image.src === "string" && image.src.length <= 900000 && SCREENSHOT.test(image.src)),
      "Use an HTTPS image or an uploaded WebP/JPEG screenshot.",
    );
  }
  if (submission) {
    check(screenshots.length > 0, "Add at least one screenshot.");
    if (owner) {
      check(
        /^@[a-z0-9][a-z0-9-]{0,38}$/i.test(raw.author.handle) &&
          raw.author.handle.slice(1).toLowerCase() === owner.toLowerCase(),
        `Author handle must match namespace owner @${owner}.`,
      );
    }
    check(JSON.stringify(raw).length < 950000, "Manifest exceeds 950 KB limit.");
  }
}
