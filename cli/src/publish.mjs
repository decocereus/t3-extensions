import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { sha256File } from "./archive.mjs";

const REGISTRY_REPO = "decocereus/t3-extensions";
const FORBIDDEN_FILES = new Set(["studio-connect.json", ".env", ".env.local", ".env.production"]);
const SLUG_PART = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const GITHUB_USER = /^[a-z0-9][a-z0-9-]{0,38}$/i;

function runCmd(cmd, args, { cwd, allowFail = false } = {}) {
  const result = NodeChildProcess.spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) {
    if (result.error.code === "ENOENT") {
      throw new Error(`Required command "${cmd}" was not found in PATH.`, { cause: result.error });
    }
    throw result.error;
  }
  if (!allowFail && result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed:\n${(result.stderr || result.stdout).trim()}`);
  }
  return result;
}

function slugifyName(name) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function parseGitHubRepoUrl(remoteUrl) {
  if (!remoteUrl) return null;
  const trimmed = remoteUrl.trim().replace(/\.git$/, "");
  const ssh = /^git@github\.com:([^/]+\/[^/]+)$/.exec(trimmed);
  if (ssh) return `https://github.com/${ssh[1]}`;
  const https = /^https:\/\/github\.com\/([^/]+\/[^/]+)$/.exec(trimmed);
  if (https) return `https://github.com/${https[1]}`;
  return null;
}

function inspectDirectorySafety(dir, kind) {
  let hasEntry = false;
  const expected = kind === "frontend" ? "index.html" : "plugin.json";

  function walk(current, depth = 0) {
    for (const entry of NodeFS.readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        throw new Error(`Symlinks are not allowed in published archives: ${entry.name}`);
      }
      if (FORBIDDEN_FILES.has(entry.name) || entry.name.startsWith(".env.")) {
        throw new Error(`Refusing to pack private file "${entry.name}". Remove it first.`);
      }
      const full = NodePath.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && depth === 0 && entry.name === expected) {
        hasEntry = true;
      }
    }
  }

  walk(dir);
  if (!hasEntry) {
    throw new Error(
      `Directory ${dir} does not contain ${expected} at its root. Build your ${kind} first.`,
    );
  }
}

function encodeScreenshot(input) {
  if (/^https:\/\//.test(input)) {
    return { src: input, alt: "Preview screenshot" };
  }
  const filePath = NodePath.resolve(input);
  if (!NodeFS.existsSync(filePath)) {
    throw new Error(`Screenshot file not found: ${filePath}`);
  }
  const ext = NodePath.extname(filePath).toLowerCase();
  const mime =
    ext === ".webp"
      ? "image/webp"
      : ext === ".jpg" || ext === ".jpeg"
        ? "image/jpeg"
        : ext === ".png"
          ? "image/png"
          : null;
  if (!mime) {
    throw new Error(`Unsupported screenshot format "${ext}". Use .webp, .jpg, or .png.`);
  }
  const bytes = NodeFS.readFileSync(filePath);
  if (mime === "image/png") {
    throw new Error(
      `Direct PNG data URLs are not accepted by registry/validate.mjs (${filePath}). Convert to WebP or JPEG (or pass an https:// screenshot URL, or use https://t3extensions.com/submit which compresses PNGs automatically).`,
    );
  }
  const dataUrl = `data:${mime};base64,${bytes.toString("base64")}`;
  if (dataUrl.length > 900_000) {
    throw new Error(
      `Screenshot ${filePath} is too large (${dataUrl.length} chars encoded; max 900,000). Compress to WebP/JPEG under 650 KB or pass an https:// image URL.`,
    );
  }
  return { src: dataUrl, alt: "Preview screenshot" };
}

export async function runPublish({
  target,
  kind = "frontend",
  trust,
  name,
  slug: explicitSlug,
  summary,
  description,
  repo,
  t3Version,
  tags,
  screenshots = [],
  github,
  authorName,
  twitter,
  permissions,
  releaseUrl,
  releaseTag,
  dryRun = false,
  cwd = process.cwd(),
  out = console.log,
}) {
  if (!target) {
    throw new Error(
      "Usage: t3ext publish <dist-dir | archive> --name <name> --summary <text> --t3-version <ver> --screenshot <webp|jpg|https-url>",
    );
  }
  if (kind !== "frontend" && kind !== "extension") {
    throw new Error(`Invalid --kind "${kind}". Use "frontend" or "extension".`);
  }
  const resolvedTrust = trust ?? (kind === "frontend" ? "frontend" : "web");
  if (kind === "frontend" && resolvedTrust !== "frontend") {
    throw new Error('Frontends must use trust "frontend".');
  }
  if (kind === "extension" && resolvedTrust !== "web" && resolvedTrust !== "native") {
    throw new Error('Extensions must use trust "web" or "native".');
  }

  const resolvedTarget = NodePath.resolve(cwd, target);
  if (!NodeFS.existsSync(resolvedTarget)) {
    throw new Error(`Target does not exist: ${resolvedTarget}`);
  }
  if (!name || name.trim().length < 1 || name.length > 64) {
    throw new Error("Pass --name <1-64 characters>.");
  }
  if (!summary || summary.trim().length < 4 || summary.length > 140) {
    throw new Error("Pass --summary <4-140 characters>.");
  }
  if (!t3Version || !t3Version.trim()) {
    throw new Error("Pass --t3-version <tested T3 Code version, e.g. 0.1.17>.");
  }
  if (!screenshots.length) {
    throw new Error("Pass at least one --screenshot <path.webp|path.jpg|https://...> (up to 4).");
  }
  if (screenshots.length > 4) {
    throw new Error("At most 4 screenshots are allowed.");
  }

  let githubUser = github?.replace(/^@/, "").trim();
  if (!githubUser && !dryRun) {
    const who = runCmd("gh", ["api", "user", "--jq", ".login"], { cwd });
    githubUser = who.stdout.trim();
  }
  if (!githubUser || !GITHUB_USER.test(githubUser)) {
    throw new Error("Pass --github <username> or sign in with `gh auth login`.");
  }
  const owner = githubUser.toLowerCase();

  let repoUrl = repo?.trim();
  if (!repoUrl) {
    const remote = runCmd("git", ["remote", "get-url", "origin"], { cwd, allowFail: true });
    if (remote.status === 0) repoUrl = parseGitHubRepoUrl(remote.stdout);
  }
  if (!repoUrl || !repoUrl.startsWith("https://")) {
    throw new Error("Pass --repo <https://github.com/owner/repo>.");
  }

  const itemName = explicitSlug ? explicitSlug.toLowerCase() : slugifyName(name);
  if (!SLUG_PART.test(itemName)) {
    throw new Error(`Invalid slug name "${itemName}". Pass --slug <lowercase-name>.`);
  }
  const fullSlug = `${owner}/${itemName}`;

  const staging = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3ext-publish-"));
  try {
    let archivePath;
    const stat = NodeFS.statSync(resolvedTarget);
    if (stat.isDirectory()) {
      inspectDirectorySafety(resolvedTarget, kind);
      const ext = kind === "frontend" ? ".tar.gz" : ".t3ext";
      archivePath = NodePath.join(staging, `${itemName}${ext}`);
      runCmd("tar", ["-czf", archivePath, "-C", resolvedTarget, "."], { cwd });
    } else {
      archivePath = resolvedTarget;
    }

    const archiveHash = sha256File(archivePath);
    const archiveName = NodePath.basename(archivePath);
    const tag = releaseTag || `t3ext-${itemName}-${new Date().toISOString().slice(0, 10)}`;

    let finalUrl = releaseUrl;
    if (!finalUrl) {
      const repoMatch = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/?$/.exec(repoUrl);
      if (!repoMatch) {
        throw new Error(
          "Could not infer GitHub release URL from --repo. Pass --url <https://.../dist.tar.gz> explicitly.",
        );
      }
      const repoSlug = repoMatch[1];
      if (dryRun) {
        finalUrl = `https://github.com/${repoSlug}/releases/download/${tag}/${archiveName}`;
      } else {
        const exists = runCmd("gh", ["release", "view", tag, "--repo", repoSlug], {
          cwd,
          allowFail: true,
        });
        if (exists.status === 0) {
          runCmd("gh", ["release", "upload", tag, archivePath, "--clobber", "--repo", repoSlug], {
            cwd,
          });
        } else {
          runCmd(
            "gh",
            [
              "release",
              "create",
              tag,
              archivePath,
              "--repo",
              repoSlug,
              "--title",
              `${name} (${tag})`,
              "--notes",
              `Published for t3extensions.com.\n\nSHA-256: \`${archiveHash}\``,
            ],
            { cwd },
          );
        }
        finalUrl = `https://github.com/${repoSlug}/releases/download/${tag}/${archiveName}`;
      }
    }

    const encodedScreenshots = screenshots.map((item) => encodeScreenshot(item));
    const parsedTags = (tags ? tags.split(",") : [kind])
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 8);
    if (parsedTags.length === 0) parsedTags.push(kind);

    const parsedPerms = permissions
      ? permissions
          .split(",")
          .map((p) => p.trim())
          .filter(Boolean)
      : kind === "frontend"
        ? ["full-frontend"]
        : [];

    const listing = {
      $schema: "../schema.json",
      slug: fullSlug,
      kind,
      name: name.trim(),
      tagline: summary.trim(),
      description: (
        description?.trim() || `${summary.trim()} Built for T3 Code ${t3Version.trim()}.`
      ).slice(0, 2000),
      author: {
        name: (authorName || githubUser).trim(),
        handle: `@${githubUser}`,
        ...(twitter ? { twitter: `@${twitter.replace(/^@/, "").trim()}` } : {}),
        url: `https://github.com/${githubUser}`,
      },
      repo: repoUrl,
      trust: resolvedTrust,
      t3Versions: [t3Version.trim()],
      tags: parsedTags,
      install: {
        type:
          kind === "frontend"
            ? finalUrl.includes("github.com/")
              ? "github-release"
              : "url"
            : "t3ext",
        url: finalUrl,
        sha256: archiveHash,
        builds: {
          [t3Version.trim()]: { url: finalUrl, sha256: archiveHash },
        },
        ...(parsedPerms.length ? { permissions: parsedPerms } : {}),
      },
      screenshots: encodedScreenshots,
      updatedAt: new Date().toISOString().slice(0, 10),
    };

    const listingFilename = `${owner}--${itemName}.json`;

    if (dryRun) {
      out(`Dry run succeeded for ${fullSlug}`);
      out(`Archive:  ${archiveName} (${archiveHash})`);
      out(`File:     registry/listings/${listingFilename}`);
      out(`Share:    Set up https://t3extensions.com/${fullSlug}/llms.txt for me.`);
      return {
        slug: fullSlug,
        filename: listingFilename,
        sha256: archiveHash,
        listing,
        prUrl: null,
      };
    }

    // Fork decocereus/t3-extensions if needed, commit only registry/listings/<owner>--<name>.json, and open a PR.
    const forkDir = NodePath.join(staging, "registry-repo");
    runCmd("gh", ["repo", "fork", REGISTRY_REPO, "--clone=false"], { cwd, allowFail: true });
    runCmd("gh", ["repo", "clone", `${githubUser}/t3-extensions`, forkDir, "--", "--depth=1"], {
      cwd,
    });
    runCmd("git", ["remote", "add", "upstream", `https://github.com/${REGISTRY_REPO}.git`], {
      cwd: forkDir,
      allowFail: true,
    });
    runCmd("git", ["fetch", "upstream", "main", "--depth=1"], { cwd: forkDir });
    const branch = `submit/${owner}-${itemName}`;
    runCmd("git", ["checkout", "-B", branch, "upstream/main"], { cwd: forkDir });

    const destFile = NodePath.join(forkDir, "registry/listings", listingFilename);
    NodeFS.mkdirSync(NodePath.dirname(destFile), { recursive: true });
    if (NodeFS.existsSync(destFile)) {
      const prev = JSON.parse(NodeFS.readFileSync(destFile, "utf8"));
      const mergedBuilds = { ...prev.install?.builds };
      if (prev.install?.url && prev.install?.sha256 && prev.t3Versions?.[0]) {
        mergedBuilds[prev.t3Versions[0]] ??= {
          url: prev.install.url,
          sha256: prev.install.sha256,
        };
      }
      mergedBuilds[t3Version.trim()] = { url: finalUrl, sha256: archiveHash };
      const entries = Object.entries(mergedBuilds).slice(-32);
      listing.install.builds = Object.fromEntries(entries);
      listing.t3Versions = [
        t3Version.trim(),
        ...(prev.t3Versions ?? []).filter((v) => v !== t3Version.trim()),
      ].slice(0, 32);
    }
    NodeFS.writeFileSync(destFile, JSON.stringify(listing, null, 2) + "\n");

    runCmd("git", ["add", `registry/listings/${listingFilename}`], { cwd: forkDir });
    runCmd("git", ["commit", "-m", `feat(registry): submit ${fullSlug}`], { cwd: forkDir });
    runCmd("git", ["push", "-u", "origin", branch, "--force-with-lease"], { cwd: forkDir });

    const prBody = [
      `Submitting **${listing.name}** (\`${fullSlug}\`) to t3extensions.com.`,
      "",
      `- Kind: \`${kind}\` (trust: \`${resolvedTrust}\`)`,
      `- Source: ${repoUrl}`,
      `- Tested T3 Code version: \`${t3Version.trim()}\``,
      `- Release archive: ${finalUrl}`,
      `- SHA-256: \`${archiveHash}\``,
    ].join("\n");

    const pr = runCmd(
      "gh",
      [
        "pr",
        "create",
        "--repo",
        REGISTRY_REPO,
        "--head",
        `${githubUser}:${branch}`,
        "--base",
        "main",
        "--title",
        `Add ${listing.name} (${fullSlug})`,
        "--body",
        prBody,
      ],
      { cwd: forkDir },
    );
    const prUrl = pr.stdout.trim();

    out(`Opened submission PR: ${prUrl}`);
    out(`Once merged, users can install with:`);
    out(`  Set up https://t3extensions.com/${fullSlug}/llms.txt for me.`);
    return { slug: fullSlug, filename: listingFilename, sha256: archiveHash, listing, prUrl };
  } finally {
    NodeFS.rmSync(staging, { recursive: true, force: true });
  }
}
