import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { sha256File } from "./archive.mjs";

const REGISTRY_REPO = "decocereus/t3-extensions";
const FORBIDDEN_FILES = new Set(["studio-connect.json", ".env", ".env.local", ".env.production"]);
const ITEM_NAME = /^[a-z0-9][a-z0-9.-]{0,63}$/;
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

function inspectDirectorySafety(dir) {
  let hasIndex = false;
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
      } else if (entry.isFile() && depth === 0 && entry.name === "index.html") {
        hasIndex = true;
      }
    }
  }
  walk(dir);
  if (!hasIndex) {
    throw new Error(`Directory ${dir} does not contain index.html at its root. Build apps/web first.`);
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
    throw new Error(`Unsupported screenshot format "${ext}". Use .webp, .jpg, or an https:// URL.`);
  }
  if (mime === "image/png") {
    throw new Error(
      `Direct PNG data URLs are not accepted (${filePath}). Convert to WebP/JPEG or pass an https:// image URL.`,
    );
  }
  const dataUrl = `data:${mime};base64,${NodeFS.readFileSync(filePath).toString("base64")}`;
  if (dataUrl.length > 900_000) {
    throw new Error(`Screenshot ${filePath} is too large (${dataUrl.length} chars; max 900,000).`);
  }
  return { src: dataUrl, alt: "Preview screenshot" };
}

// Builds dist.tar.gz, uploads a GitHub Release on the author's repo, and writes/updates <name>.json
// (or t3frontend.json) right in the author's repo so it is immediately installable by URL with zero central PR.
export async function runInit({
  target,
  title,
  name: explicitName,
  summary,
  description,
  repo,
  t3Version,
  tags,
  screenshots = [],
  github,
  authorName,
  twitter,
  releaseUrl,
  releaseTag,
  outFile,
  branch = "main",
  dryRun = false,
  cwd = process.cwd(),
  out = console.log,
}) {
  if (!target) {
    throw new Error(
      "Usage: t3ext init <dist-dir | archive> --title <title> --summary <text> --t3-version <ver> --screenshot <webp|jpg|url>",
    );
  }
  const resolvedTarget = NodePath.resolve(cwd, target);
  if (!NodeFS.existsSync(resolvedTarget)) {
    throw new Error(`Target does not exist: ${resolvedTarget}`);
  }
  if (!title || title.trim().length < 1 || title.length > 64) {
    throw new Error("Pass --title <1-64 characters>.");
  }
  if (!summary || summary.trim().length < 4 || summary.length > 140) {
    throw new Error("Pass --summary <4-140 characters>.");
  }
  if (!t3Version || !t3Version.trim()) {
    throw new Error("Pass --t3-version <tested T3 Code version, e.g. 0.1.18>.");
  }
  if (!screenshots.length || screenshots.length > 4) {
    throw new Error("Pass 1 to 4 --screenshot values (.webp, .jpg, or https:// URL).");
  }

  let githubUser = github?.replace(/^@/, "").trim();
  if (!githubUser && !dryRun) {
    githubUser = runCmd("gh", ["api", "user", "--jq", ".login"], { cwd }).stdout.trim();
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

  const itemName = explicitName ? explicitName.toLowerCase() : slugifyName(title);
  if (!ITEM_NAME.test(itemName)) {
    throw new Error(`Invalid frontend name "${itemName}". Pass --name <lowercase-name>.`);
  }

  const staging = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3ext-init-"));
  try {
    let archivePath;
    if (NodeFS.statSync(resolvedTarget).isDirectory()) {
      inspectDirectorySafety(resolvedTarget);
      archivePath = NodePath.join(staging, `${itemName}.tar.gz`);
      runCmd("tar", ["-czf", archivePath, "-C", resolvedTarget, "."], { cwd });
    } else {
      archivePath = resolvedTarget;
    }

    const archiveHash = sha256File(archivePath);
    const archiveName = NodePath.basename(archivePath);
    const tag = releaseTag || `t3ext-${itemName}-${new Date().toISOString().slice(0, 10)}`;

    const repoMatch = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/?$/.exec(repoUrl);
    let finalUrl = releaseUrl;
    if (!finalUrl) {
      if (!repoMatch) {
        throw new Error("Could not infer GitHub release URL from --repo. Pass --url explicitly.");
      }
      const repoSlug = repoMatch[1];
      if (!dryRun) {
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
              `${title} (${tag})`,
              "--notes",
              `Custom T3 Code frontend release.\n\nSHA-256: \`${archiveHash}\``,
            ],
            { cwd },
          );
        }
      }
      finalUrl = `https://github.com/${repoSlug}/releases/download/${tag}/${archiveName}`;
    }

    const manifestFile = NodePath.resolve(cwd, outFile || `t3/${itemName}.json`);
    let prev = null;
    if (NodeFS.existsSync(manifestFile)) {
      try {
        prev = JSON.parse(NodeFS.readFileSync(manifestFile, "utf8"));
      } catch {
        prev = null;
      }
    }

    const mergedBuilds = { ...prev?.install?.builds };
    if (prev?.install?.url && prev?.install?.sha256 && prev?.t3Versions?.[0]) {
      mergedBuilds[prev.t3Versions[0]] ??= {
        url: prev.install.url,
        sha256: prev.install.sha256,
      };
    }
    mergedBuilds[t3Version.trim()] = { url: finalUrl, sha256: archiveHash };

    const t3Versions = [
      t3Version.trim(),
      ...(prev?.t3Versions ?? []).filter((v) => v !== t3Version.trim()),
    ].slice(0, 32);

    const parsedTags = (tags ? tags.split(",") : ["frontend"])
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 8);
    if (parsedTags.length === 0) parsedTags.push("frontend");

    const manifest = {
      $schema: "https://t3extensions.com/schema/frontend.json",
      name: itemName,
      title: title.trim(),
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
      t3Versions,
      tags: parsedTags,
      install: {
        type: finalUrl.includes("github.com/") ? "github-release" : "url",
        url: finalUrl,
        sha256: archiveHash,
        builds: Object.fromEntries(Object.entries(mergedBuilds).slice(-32)),
      },
      screenshots: screenshots.map((s) => encodeScreenshot(s)),
      updatedAt: new Date().toISOString().slice(0, 10),
    };

    if (!dryRun) {
      NodeFS.mkdirSync(NodePath.dirname(manifestFile), { recursive: true });
      NodeFS.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n");
    }

    const relPath = NodePath.relative(cwd, manifestFile).replace(/\\/g, "/");
    const rawUrl = repoMatch
      ? `https://raw.githubusercontent.com/${repoMatch[1]}/${branch}/${relPath}`
      : null;
    const templateUrl = repoMatch
      ? `https://raw.githubusercontent.com/${repoMatch[1]}/${branch}/${NodePath.posix.dirname(relPath) === "." ? "" : NodePath.posix.dirname(relPath) + "/"}{name}.json`
      : null;

    out(`${dryRun ? "Dry run" : "Wrote"} ${relPath} (${archiveHash.slice(0, 12)})`);
    if (rawUrl) {
      out("");
      out("Share immediately (no central PR needed):");
      out(`  npx t3extensions install ${rawUrl}`);
    }
    return {
      owner,
      namespace: `@${owner}`,
      name: itemName,
      slug: `${owner}/${itemName}`,
      ref: `@${owner}/${itemName}`,
      sha256: archiveHash,
      manifestFile,
      manifest,
      rawUrl,
      templateUrl,
    };
  } finally {
    NodeFS.rmSync(staging, { recursive: true, force: true });
  }
}

// One-time registration of @owner -> url template in decocereus/t3-extensions.
export async function runPublish(options) {
  const result = await runInit(options);
  const { owner, namespace, name, templateUrl, manifest } = result;
  const out = options.out ?? console.log;
  const cwd = options.cwd ?? process.cwd();
  const nsUrl = options.namespaceUrl || templateUrl;
  if (!nsUrl || !nsUrl.includes("{name}")) {
    throw new Error("Could not infer namespace URL template. Pass --namespace-url https://.../{name}.json.");
  }

  const nsPayload = {
    $schema: "https://t3extensions.com/schema/namespace.json",
    namespace,
    url: nsUrl,
    homepage: manifest.repo,
    items: [name],
  };

  if (options.dryRun) {
    out(`Namespace file: registry/namespaces/${owner}.json`);
    out(`Template:       ${nsUrl}`);
    return { ...result, namespaceEntry: nsPayload, prUrl: null };
  }

  const staging = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3ext-publish-"));
  try {
    const forkDir = NodePath.join(staging, "registry-repo");
    const githubUser = manifest.author.handle.slice(1);
    runCmd("gh", ["repo", "fork", REGISTRY_REPO, "--clone=false"], { cwd, allowFail: true });
    runCmd("gh", ["repo", "clone", `${githubUser}/t3-extensions`, forkDir, "--", "--depth=1"], {
      cwd,
    });
    runCmd("git", ["remote", "add", "upstream", `https://github.com/${REGISTRY_REPO}.git`], {
      cwd: forkDir,
      allowFail: true,
    });
    runCmd("git", ["fetch", "upstream", "main", "--depth=1"], { cwd: forkDir });
    const branch = `register/${owner}`;
    runCmd("git", ["checkout", "-B", branch, "upstream/main"], { cwd: forkDir });

    const destFile = NodePath.join(forkDir, "registry/namespaces", `${owner}.json`);
    NodeFS.mkdirSync(NodePath.dirname(destFile), { recursive: true });
    if (NodeFS.existsSync(destFile)) {
      const prev = JSON.parse(NodeFS.readFileSync(destFile, "utf8"));
      nsPayload.items = Array.from(new Set([...(prev.items ?? []), name])).slice(0, 32);
    }
    NodeFS.writeFileSync(destFile, JSON.stringify(nsPayload, null, 2) + "\n");

    runCmd("git", ["add", `registry/namespaces/${owner}.json`], { cwd: forkDir });
    runCmd("git", ["commit", "-m", `feat(registry): register namespace ${namespace}`], {
      cwd: forkDir,
    });
    runCmd("git", ["push", "-u", "origin", branch, "--force-with-lease"], { cwd: forkDir });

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
        `Register ${namespace} (${name})`,
        "--body",
        `Registers decentralized namespace \`${namespace}\` -> \`${nsUrl}\` with item \`${name}\`.\n\nMake sure your repo's manifest is pushed to GitHub before CI runs.`,
      ],
      { cwd: forkDir },
    );
    const prUrl = pr.stdout.trim();
    out(`Opened one-time namespace PR: ${prUrl}`);
    out(`After merge, anyone can run: npx t3extensions install ${namespace}/${name}`);
    out("Future updates only need `npx t3extensions init` in your own repo.");
    return { ...result, namespaceEntry: nsPayload, prUrl };
  } finally {
    NodeFS.rmSync(staging, { recursive: true, force: true });
  }
}
