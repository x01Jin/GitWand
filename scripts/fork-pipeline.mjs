#!/usr/bin/env node
/**
 * Deterministic helpers for `.github/workflows/fork-pipeline.yml`.
 *
 * Kept zero-dependency (Node.js built-ins only) so it runs identically on
 * Ubuntu (`sync`) and Windows (`release`) runners and can be unit-tested
 * directly with `node --test scripts/fork-pipeline.test.mjs`.
 */

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Paths whose modification affects the Windows desktop fork binary or its
 * runtime dependencies. Documentation, website, CLI/MCP/VSCode packages, and
 * agent rules do not alter the desktop installer and therefore do not need a
 * 19-minute Windows release build.
 */
export const DESKTOP_RELEASE_PATH_RULES = Object.freeze({
  exact: new Set([
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
  ]),
  prefixes: [
    "apps/desktop/",
    "packages/core/",
  ],
  ignoredSuffixes: [
    ".md",
  ],
});

/**
 * Normalize a git path to forward slashes without leading `./`.
 * @param {string} filePath
 */
export function normalizePath(filePath) {
  return filePath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Return true if a changed repository path can affect the Windows desktop build.
 * @param {string} filePath
 */
export function isDesktopReleasePath(filePath) {
  const p = normalizePath(filePath);
  if (!p) return false;
  if (DESKTOP_RELEASE_PATH_RULES.exact.has(p)) return true;
  if (!DESKTOP_RELEASE_PATH_RULES.prefixes.some((prefix) => p.startsWith(prefix))) {
    return false;
  }
  const lower = p.toLowerCase();
  if (DESKTOP_RELEASE_PATH_RULES.ignoredSuffixes.some((suffix) => lower.endsWith(suffix))) {
    return false;
  }
  return true;
}

/**
 * Partition changed files into desktop-release-relevant and skipped lists.
 * @param {string[]} files
 */
export function classifyChangedFiles(files) {
  const relevant = [];
  const skipped = [];
  for (const raw of files) {
    const p = normalizePath(raw);
    if (!p) continue;
    if (isDesktopReleasePath(p)) relevant.push(p);
    else skipped.push(p);
  }
  return {
    releaseNeeded: relevant.length > 0,
    relevant,
    skipped,
  };
}

/**
 * Compute the fork semver from upstream's base version.
 *
 * Tauri compares semver strictly: `3.15.6-fork.1` sorts LOWER than `3.15.6`
 * and would never be offered as an update over an installed `3.15.6`. Bumping
 * the patch by +1 (`3.15.7-fork.<runNumber>.<runAttempt>`) guarantees every
 * fork build sorts above its upstream base while sorting below the next
 * upstream release (`3.15.7`).
 *
 * @param {string} baseVersion
 * @param {number|string} runNumber
 * @param {number|string} runAttempt
 */
export function computeForkVersion(baseVersion, runNumber, runAttempt) {
  const trimmed = String(baseVersion ?? "").trim();
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid upstream semver version: "${baseVersion}"`);
  }
  const run = Number.parseInt(String(runNumber), 10);
  const attempt = Number.parseInt(String(runAttempt), 10);
  if (!Number.isInteger(run) || run < 1) {
    throw new Error(`Invalid run number: "${runNumber}"`);
  }
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error(`Invalid run attempt: "${runAttempt}"`);
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const upstream = `${major}.${minor}.${patch}`;
  const version = `${major}.${minor}.${patch + 1}-fork.${run}.${attempt}`;
  return {
    upstream,
    version,
    tagName: `fork-v${version}`,
    releaseName: `GitWand fork ${version}`,
  };
}

/**
 * Replace `version = "..."` strictly inside the `[package]` section of a
 * Cargo.toml file so dependency tables or comments are never mutated.
 *
 * @param {string} cargoToml
 * @param {string} newVersion
 */
export function patchCargoTomlVersion(cargoToml, newVersion) {
  const eol = cargoToml.includes("\r\n") ? "\r\n" : "\n";
  const lines = cargoToml.split(/\r?\n/);
  let inPackage = false;
  let patched = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (/^\[.*\]$/.test(trimmed)) {
      inPackage = trimmed === "[package]";
      continue;
    }
    if (inPackage && /^version\s*=\s*"[^"]*"/.test(trimmed)) {
      lines[i] = lines[i].replace(/^(\s*version\s*=\s*)"[^"]*"/, `$1"${newVersion}"`);
      patched = true;
      break;
    }
  }

  if (!patched) {
    throw new Error("Could not find `version = \"...\"` inside [package] in Cargo.toml");
  }
  return lines.join(eol);
}

/**
 * Patch desktop package.json, tauri.conf.json, and Cargo.toml in place, then
 * verify the written files match the requested fork metadata.
 *
 * @param {{
 *   repoRoot: string;
 *   version: string;
 *   repository: string;
 *   updaterPubkey: string;
 * }} opts
 */
export function patchDesktopMetadata({ repoRoot, version, repository, updaterPubkey }) {
  const trimmedVersion = String(version ?? "").trim();
  const trimmedRepo = String(repository ?? "").trim();
  const trimmedKey = String(updaterPubkey ?? "").trim();

  if (!trimmedVersion) throw new Error("FORK_VERSION is missing or empty");
  if (!/^[^/\s]+\/[^/\s]+$/.test(trimmedRepo)) {
    throw new Error(`Invalid repository slug: "${repository}"`);
  }
  if (!trimmedKey) throw new Error("FORK_UPDATER_PUBKEY variable is missing or empty");

  const expectedEndpoint = `https://github.com/${trimmedRepo}/releases/latest/download/latest.json`;

  const pkgPath = resolve(repoRoot, "apps/desktop/package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  pkg.version = trimmedVersion;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");

  const confPath = resolve(repoRoot, "apps/desktop/src-tauri/tauri.conf.json");
  const conf = JSON.parse(readFileSync(confPath, "utf8"));
  conf.version = trimmedVersion;
  conf.plugins ??= {};
  conf.plugins.updater ??= {};
  conf.plugins.updater.pubkey = trimmedKey;
  conf.plugins.updater.endpoints = [expectedEndpoint];
  writeFileSync(confPath, `${JSON.stringify(conf, null, 2)}\n`, "utf8");

  const cargoPath = resolve(repoRoot, "apps/desktop/src-tauri/Cargo.toml");
  const cargoBefore = readFileSync(cargoPath, "utf8");
  const cargoAfter = patchCargoTomlVersion(cargoBefore, trimmedVersion);
  writeFileSync(cargoPath, cargoAfter, "utf8");

  // Roundtrip verification: fail fast before spending 15+ minutes compiling.
  const verifyPkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const verifyConf = JSON.parse(readFileSync(confPath, "utf8"));
  const verifyCargo = readFileSync(cargoPath, "utf8");

  if (verifyPkg.version !== trimmedVersion) {
    throw new Error(`Verification failed: ${pkgPath} version mismatch`);
  }
  if (verifyConf.version !== trimmedVersion) {
    throw new Error(`Verification failed: ${confPath} version mismatch`);
  }
  if (verifyConf.plugins?.updater?.pubkey !== trimmedKey) {
    throw new Error(`Verification failed: ${confPath} updater pubkey mismatch`);
  }
  if (
    !Array.isArray(verifyConf.plugins?.updater?.endpoints) ||
    verifyConf.plugins.updater.endpoints.length !== 1 ||
    verifyConf.plugins.updater.endpoints[0] !== expectedEndpoint
  ) {
    throw new Error(`Verification failed: ${confPath} updater endpoints mismatch`);
  }
  if (!verifyCargo.includes(`version = "${trimmedVersion}"`)) {
    throw new Error(`Verification failed: ${cargoPath} version mismatch`);
  }

  return {
    version: trimmedVersion,
    endpoint: expectedEndpoint,
    files: [pkgPath, confPath, cargoPath],
  };
}

/**
 * Build concise, human-readable release notes used in both the GitHub Release
 * body and Tauri's `latest.json` update dialog.
 *
 * @param {{
 *   repository: string;
 *   branch?: string;
 *   commitSha: string;
 *   upstreamVersion: string;
 *   previousTag?: string | null;
 *   commits?: string[];
 *   maxCommits?: number;
 * }} opts
 */
export function buildReleaseBody({
  repository,
  branch = "custom",
  commitSha,
  upstreamVersion,
  previousTag = null,
  commits = [],
  maxCommits = 12,
}) {
  const shortSha = commitSha.slice(0, 8);
  const lines = [
    `Fork build from \`${repository}\` \`${branch}\` at \`${shortSha}\` (\`${commitSha}\`).`,
    "",
    `Upstream base: \`${upstreamVersion}\`.`,
  ];

  const cleanCommits = commits.map((c) => c.trim()).filter(Boolean);
  if (cleanCommits.length > 0) {
    lines.push("");
    lines.push(previousTag ? `Changes since \`${previousTag}\`:` : "Recent changes:");
    const shown = cleanCommits.slice(0, maxCommits);
    for (const entry of shown) {
      lines.push(`- ${entry}`);
    }
    if (cleanCommits.length > maxCommits) {
      lines.push(`- ...and ${cleanCommits.length - maxCommits} more commit(s)`);
    }
  }

  return lines.join("\n");
}

/**
 * Write key/value outputs (including multiline values) to `$GITHUB_OUTPUT`.
 * @param {string | undefined} outputFile
 * @param {Record<string, string>} entries
 */
export function writeGithubOutputs(outputFile, entries) {
  if (!outputFile) return;
  const chunks = [];
  for (const [key, value] of Object.entries(entries)) {
    const text = String(value);
    if (text.includes("\n") || text.includes("\r")) {
      let delimiter = `EOF_${key}`;
      while (text.includes(delimiter)) delimiter += "_X";
      chunks.push(`${key}<<${delimiter}\n${text}\n${delimiter}\n`);
    } else {
      chunks.push(`${key}=${text}\n`);
    }
  }
  appendFileSync(outputFile, chunks.join(""), "utf8");
}

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function tryGit(args, cwd) {
  try {
    return git(args, cwd);
  } catch {
    return "";
  }
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        opts[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          opts[token.slice(2)] = next;
          i++;
        } else {
          opts[token.slice(2)] = "true";
        }
      }
    }
  }
  return opts;
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const opts = parseCliArgs(rest);
  const repoRoot = resolve(opts["repo-root"] || process.cwd());
  const outputFile = opts["github-output"] || process.env.GITHUB_OUTPUT;

  if (command === "classify-changes") {
    const base = opts.base;
    const head = opts.head || "HEAD";
    if (!base) throw new Error("classify-changes requires --base <rev>");
    const raw = git(["diff", "--name-only", `${base}..${head}`], repoRoot);
    const files = raw ? raw.split(/\r?\n/) : [];
    const result = classifyChangedFiles(files);
    writeGithubOutputs(outputFile, {
      release_needed: String(result.releaseNeeded),
      relevant_count: String(result.relevant.length),
      skipped_count: String(result.skipped.length),
      relevant_files: result.relevant.slice(0, 20).join(", "),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === "compute-release") {
    const runNumber = opts["run-number"] || process.env.GITHUB_RUN_NUMBER;
    const runAttempt = opts["run-attempt"] || process.env.GITHUB_RUN_ATTEMPT;
    const repository = opts.repository || process.env.GITHUB_REPOSITORY;
    const branch = opts.branch || "custom";

    const confPath = resolve(repoRoot, "apps/desktop/src-tauri/tauri.conf.json");
    const conf = JSON.parse(readFileSync(confPath, "utf8"));
    const ver = computeForkVersion(conf.version, runNumber, runAttempt);
    const commitSha = git(["rev-parse", "HEAD"], repoRoot);
    const previousTag =
      tryGit(["describe", "--tags", "--abbrev=0", "--match", "fork-v*", "HEAD~1"], repoRoot) ||
      null;

    const logRange = previousTag ? `${previousTag}..HEAD` : "-n10";
    const logArgs = previousTag
      ? ["log", "--no-merges", "--pretty=format:%s (%h)", logRange]
      : ["log", "--no-merges", "-n", "10", "--pretty=format:%s (%h)", "HEAD"];
    const rawCommits = tryGit(logArgs, repoRoot);
    const commits = rawCommits ? rawCommits.split(/\r?\n/) : [];

    const releaseBody = buildReleaseBody({
      repository,
      branch,
      commitSha,
      upstreamVersion: ver.upstream,
      previousTag,
      commits,
    });

    writeGithubOutputs(outputFile, {
      version: ver.version,
      upstream: ver.upstream,
      tag_name: ver.tagName,
      release_name: ver.releaseName,
      commit_sha: commitSha,
      short_sha: commitSha.slice(0, 8),
      previous_tag: previousTag || "",
      release_body: releaseBody,
    });

    console.log(
      JSON.stringify(
        {
          ...ver,
          commitSha,
          previousTag,
          commitCount: commits.length,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === "patch-metadata") {
    const version = opts.version || process.env.FORK_VERSION;
    const repository = opts.repository || process.env.GITHUB_REPOSITORY;
    const updaterPubkey = opts.pubkey || process.env.FORK_UPDATER_PUBKEY;
    const result = patchDesktopMetadata({
      repoRoot,
      version,
      repository,
      updaterPubkey,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  throw new Error(
    `Unknown command "${command ?? ""}". Expected one of: classify-changes, compute-release, patch-metadata`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
