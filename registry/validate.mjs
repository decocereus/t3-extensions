const SLUG = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9.-]{0,63}$/;
const HASH = /^[a-f0-9]{64}$/;
const SCREENSHOT = /^data:image\/(webp|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;

function https(value) {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password;
}

function text(value, min, max) {
  return typeof value === "string" && value.trim().length >= min && value.length <= max;
}

export function validateListing(raw, file, { submission = false } = {}) {
  function check(valid, message) {
    if (!valid) throw new Error(`${file}: ${message}`);
  }

  check(raw && typeof raw === "object", "Expected a listing.");
  check(typeof raw.slug === "string" && SLUG.test(raw.slug), "Invalid listing slug.");
  check(["frontend", "extension"].includes(raw.kind), "Choose a frontend or extension.");
  const frontend = raw.kind === "frontend";
  check(
    frontend ? raw.trust === "frontend" : ["web", "native"].includes(raw.trust),
    "Invalid access level.",
  );
  check(text(raw.name, 1, 64), "Add a name of up to 64 characters.");
  check(text(raw.tagline, 4, 140), "Use 4–140 characters for the summary.");
  check(text(raw.description, 10, 2000), "Use 10–2,000 characters for the description.");
  check(text(raw.author?.name, 1, 64) && text(raw.author.handle, 1, 64), "Add creator credit.");
  check(
    !raw.author.twitter || /^@[A-Za-z0-9_]{1,15}$/.test(raw.author.twitter),
    "Invalid X handle.",
  );
  check(!raw.author.url || https(raw.author.url), "Invalid author URL.");
  check(https(raw.repo), "Enter an HTTPS source repository.");
  check(
    Array.isArray(raw.t3Versions) &&
      raw.t3Versions.length &&
      raw.t3Versions.every((v) => text(v, 1, 100)),
    "Enter a tested T3 Code version.",
  );
  check(
    Array.isArray(raw.tags) &&
      raw.tags.length &&
      raw.tags.length <= 8 &&
      raw.tags.every((tag) => /^[a-z0-9][a-z0-9-]{0,23}$/.test(tag)),
    "Invalid tags.",
  );
  const install = raw.install;
  const types = frontend ? ["url", "github-release"] : ["t3ext"];
  const example = !submission && install?.type === (frontend ? "source" : "bundled");
  check(example || types.includes(install?.type), "Invalid package type.");
  if (!example) {
    check(https(install.url), "Enter an HTTPS release URL.");
    check(
      typeof install.sha256 === "string" && HASH.test(install.sha256),
      "Enter the release SHA-256.",
    );
  }
  check(
    install.permissions === undefined ||
      (Array.isArray(install.permissions) && install.permissions.every((p) => text(p, 1, 100))),
    "Invalid permissions.",
  );
  if (install.builds !== undefined) {
    check(
      install.builds && typeof install.builds === "object" && !Array.isArray(install.builds),
      "Invalid builds map.",
    );
    const buildEntries = Object.entries(install.builds);
    check(buildEntries.length <= 32, "At most 32 per-version builds are allowed.");
    for (const [ver, entry] of buildEntries) {
      check(text(ver, 1, 100), "Invalid version key in install.builds.");
      check(entry && typeof entry === "object" && !Array.isArray(entry), "Invalid build entry.");
      check(https(entry.url), `Invalid HTTPS URL for build ${ver}.`);
      check(
        typeof entry.sha256 === "string" && HASH.test(entry.sha256),
        `Invalid SHA-256 for build ${ver}.`,
      );
      if (submission) {
        check(
          (frontend ? /\.(zip|tgz|tar\.gz)$/i : /\.t3ext$/i).test(new URL(entry.url).pathname),
          `Build ${ver} must link directly to a release archive.`,
        );
      }
    }
  }
  check(/^\d{4}-\d{2}-\d{2}$/.test(raw.updatedAt), "Invalid update date.");
  const screenshots = raw.screenshots ?? [];
  check(Array.isArray(screenshots) && screenshots.length <= 4, "Use up to four screenshots.");
  for (const image of screenshots) {
    check(text(image?.alt, 1, 250), "Describe each screenshot.");
    check(
      https(image.src) ||
        (typeof image.src === "string" && image.src.length <= 900000 && SCREENSHOT.test(image.src)),
      "Use an HTTPS image or an uploaded screenshot.",
    );
  }
  if (submission) {
    check(screenshots.length, "Add a screenshot.");
    check(
      /^@[a-z0-9][a-z0-9-]{0,38}$/i.test(raw.author.handle) &&
        raw.author.handle.slice(1).toLowerCase() === raw.slug.split("/")[0],
      "Use your GitHub username as the listing owner.",
    );
    check(
      (frontend ? /\.(zip|tgz|tar\.gz)$/i : /\.t3ext$/i).test(new URL(install.url).pathname),
      "Link directly to the release archive.",
    );
    check(!raw.featured && !raw.verified, "Only reviewers can feature or verify listings.");
    check(JSON.stringify(raw).length < 950000, "Use fewer or smaller screenshots.");
  }
}
