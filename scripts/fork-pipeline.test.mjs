import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildReleaseBody,
  classifyChangedFiles,
  computeForkVersion,
  isDesktopReleasePath,
  patchCargoTomlVersion,
  patchDesktopMetadata,
  writeGithubOutputs,
} from "./fork-pipeline.mjs";

describe("computeForkVersion", () => {
  it("bumps upstream patch by +1 so Tauri semver orders fork updates above upstream", () => {
    assert.deepEqual(computeForkVersion("3.15.6", 25, 1), {
      upstream: "3.15.6",
      version: "3.15.7-fork.25.1",
      tagName: "fork-v3.15.7-fork.25.1",
      releaseName: "GitWand fork 3.15.7-fork.25.1",
    });
  });

  it("handles prerelease suffixes on upstream base cleanly", () => {
    const result = computeForkVersion("4.0.0-beta.1", "42", "2");
    assert.equal(result.upstream, "4.0.0");
    assert.equal(result.version, "4.0.1-fork.42.2");
  });

  it("rejects malformed semver or non-positive run metadata", () => {
    assert.throws(() => computeForkVersion("invalid", 1, 1), /Invalid upstream semver/);
    assert.throws(() => computeForkVersion("3.15.6", 0, 1), /Invalid run number/);
    assert.throws(() => computeForkVersion("3.15.6", 1, 0), /Invalid run attempt/);
  });
});

describe("classifyChangedFiles / isDesktopReleasePath", () => {
  it("skips docs, agent rules, website, CLI, MCP, and VS Code changes", () => {
    const result = classifyChangedFiles([
      "AGENTS.md",
      "CLAUDE.md",
      "README.md",
      "CHANGELOG.md",
      "roadmap.md",
      ".claude/skills/release/SKILL.md",
      "apps/desktop/CLAUDE.md",
      "packages/core/CLAUDE.md",
      "packages/cli/src/index.ts",
      "packages/mcp/src/server.ts",
      "packages/vscode/src/extension.ts",
      "website/changelog.md",
      ".github/workflows/ci.yml",
    ]);
    assert.equal(result.releaseNeeded, false);
    assert.deepEqual(result.relevant, []);
    assert.equal(result.skipped.length, 13);
  });

  it("triggers a release when desktop, core, or root lockfiles change", () => {
    const result = classifyChangedFiles([
      "AGENTS.md",
      "apps/desktop/src-tauri/Cargo.lock",
      "apps/desktop/src/composables/useRepoTabs.ts",
      "packages/core/src/resolver.ts",
      "pnpm-lock.yaml",
    ]);
    assert.equal(result.releaseNeeded, true);
    assert.deepEqual(result.relevant, [
      "apps/desktop/src-tauri/Cargo.lock",
      "apps/desktop/src/composables/useRepoTabs.ts",
      "packages/core/src/resolver.ts",
      "pnpm-lock.yaml",
    ]);
    assert.deepEqual(result.skipped, ["AGENTS.md"]);
  });

  it("normalizes Windows backslashes and leading ./ prefixes", () => {
    assert.equal(isDesktopReleasePath(".\\apps\\desktop\\src-tauri\\tauri.conf.json"), true);
    assert.equal(isDesktopReleasePath(".\\apps\\desktop\\README.md"), false);
  });
});

describe("patchCargoTomlVersion", () => {
  it("only updates version inside [package] and preserves line endings and dependencies", () => {
    const sample = [
      "# version = \"0.0.0\" comment",
      "[dependencies]",
      'serde = { version = "1.0.0" }',
      "",
      "[package]",
      'name = "gitwand-desktop"',
      'version = "3.15.6"',
      'edition = "2021"',
      "",
      "[build-dependencies]",
      'tauri-build = { version = "2" }',
    ].join("\r\n");

    const updated = patchCargoTomlVersion(sample, "3.15.7-fork.30.1");
    assert.ok(updated.includes('version = "3.15.7-fork.30.1"'));
    assert.ok(updated.includes('serde = { version = "1.0.0" }'));
    assert.ok(updated.includes('tauri-build = { version = "2" }'));
    assert.ok(updated.includes("\r\n"));
  });

  it("throws if [package] has no version field", () => {
    assert.throws(
      () => patchCargoTomlVersion('[package]\nname = "x"\n', "3.15.7-fork.1.1"),
      /Could not find/,
    );
  });
});

describe("patchDesktopMetadata", () => {
  it("patches package.json, tauri.conf.json, and Cargo.toml with fork-only updater config", () => {
    const dir = mkdtempSync(join(tmpdir(), "gitwand-fork-pipeline-"));
    try {
      mkdirSync(join(dir, "apps/desktop/src-tauri"), { recursive: true });
      writeFileSync(
        join(dir, "apps/desktop/package.json"),
        JSON.stringify({ name: "@gitwand/desktop", version: "3.15.6" }, null, 2),
        "utf8",
      );
      writeFileSync(
        join(dir, "apps/desktop/src-tauri/tauri.conf.json"),
        JSON.stringify(
          {
            version: "3.15.6",
            plugins: {
              updater: {
                pubkey: "upstream-key",
                endpoints: [
                  "https://github.com/devlint/GitWand/releases/latest/download/latest.json",
                  "https://gitwand.app/update/latest.json",
                ],
              },
            },
          },
          null,
          2,
        ),
        "utf8",
      );
      writeFileSync(
        join(dir, "apps/desktop/src-tauri/Cargo.toml"),
        '[package]\nname = "gitwand-desktop"\nversion = "3.15.6"\n',
        "utf8",
      );

      const res = patchDesktopMetadata({
        repoRoot: dir,
        version: "3.15.7-fork.26.1",
        repository: "x01Jin/GitWand",
        updaterPubkey: "  fork-pubkey-base64  ",
      });

      assert.equal(res.endpoint, "https://github.com/x01Jin/GitWand/releases/latest/download/latest.json");

      const pkg = JSON.parse(readFileSync(join(dir, "apps/desktop/package.json"), "utf8"));
      const conf = JSON.parse(readFileSync(join(dir, "apps/desktop/src-tauri/tauri.conf.json"), "utf8"));
      const cargo = readFileSync(join(dir, "apps/desktop/src-tauri/Cargo.toml"), "utf8");

      assert.equal(pkg.version, "3.15.7-fork.26.1");
      assert.equal(conf.version, "3.15.7-fork.26.1");
      assert.equal(conf.plugins.updater.pubkey, "fork-pubkey-base64");
      assert.deepEqual(conf.plugins.updater.endpoints, [
        "https://github.com/x01Jin/GitWand/releases/latest/download/latest.json",
      ]);
      assert.ok(cargo.includes('version = "3.15.7-fork.26.1"'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails fast when FORK_UPDATER_PUBKEY is blank", () => {
    assert.throws(
      () =>
        patchDesktopMetadata({
          repoRoot: tmpdir(),
          version: "3.15.7-fork.26.1",
          repository: "x01Jin/GitWand",
          updaterPubkey: "   ",
        }),
      /FORK_UPDATER_PUBKEY/,
    );
  });
});

describe("buildReleaseBody and writeGithubOutputs", () => {
  it("formats commit SHA, upstream base, and truncated commit list", () => {
    const body = buildReleaseBody({
      repository: "x01Jin/GitWand",
      commitSha: "82f1f4821234567890abcdef1234567890abcdef",
      upstreamVersion: "3.15.6",
      previousTag: "fork-v3.15.7-fork.17.1",
      commits: ["fix: one (11111111)", "fix: two (22222222)", "fix: three (33333333)"],
      maxCommits: 2,
    });

    assert.match(body, /`custom` at `82f1f482` \(`82f1f4821234567890abcdef1234567890abcdef`\)/);
    assert.match(body, /Upstream base: `3\.15\.6`/);
    assert.match(body, /Changes since `fork-v3\.15\.7-fork\.17\.1`:/);
    assert.match(body, /- fix: one \(11111111\)/);
    assert.match(body, /\.\.\.and 1 more commit\(s\)/);
  });

  it("serializes single-line and multiline outputs safely for GITHUB_OUTPUT", () => {
    const dir = mkdtempSync(join(tmpdir(), "gitwand-gh-out-"));
    const outPath = join(dir, "github_output.txt");
    try {
      writeGithubOutputs(outPath, {
        commit_sha: "82f1f482",
        release_body: "line 1\nline 2",
      });
      const content = readFileSync(outPath, "utf8");
      assert.match(content, /^commit_sha=82f1f482$/m);
      assert.match(content, /release_body<<EOF_release_body\nline 1\nline 2\nEOF_release_body\n/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
