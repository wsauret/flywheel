import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readGitMetadata } from "../../../../src/infra/platform/git-metadata.js";
import { temporaryDirectories } from "../../../helpers/directories.js";

const tempDir = temporaryDirectories();

describe("readGitMetadata", () => {
  it("recognizes a new .git directory as its own common directory with absent or empty commondir", () => {
    const gitDir = join(tempDir("flywheel-git-metadata-"), ".git");
    expect(readGitMetadata(gitDir)).toBeUndefined();

    mkdirSync(gitDir);
    expect(readGitMetadata(gitDir)).toEqual({ gitDir, commonDir: gitDir });

    writeFileSync(join(gitDir, "commondir"), "\n");
    expect(readGitMetadata(gitDir)).toEqual({ gitDir, commonDir: gitDir });
  });

  it("resolves a relative gitdir pointer against the directory that holds the entry", () => {
    const root = tempDir("flywheel-git-metadata-");
    const gitDir = join(root, "main", ".git");
    mkdirSync(gitDir, { recursive: true });
    mkdirSync(join(root, "linked"));
    const entry = join(root, "linked", ".git");
    writeFileSync(entry, "gitdir: ../main/.git\n");

    expect(readGitMetadata(entry)).toEqual({ gitDir, commonDir: gitDir });
  });

  it("returns undefined when a .git file holds a malformed pointer", () => {
    const entry = join(tempDir("flywheel-git-metadata-"), ".git");
    writeFileSync(entry, "not a pointer\n");
    expect(readGitMetadata(entry)).toBeUndefined();

    writeFileSync(entry, "gitdir:   \n");
    expect(readGitMetadata(entry)).toBeUndefined();
  });

  it("follows an absolute gitdir pointer and resolves commondir against it", () => {
    const root = tempDir("flywheel-git-metadata-");
    const commonDir = join(root, "main", ".git");
    const gitDir = join(commonDir, "worktrees", "linked");
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(gitDir, "commondir"), "../..\n");
    mkdirSync(join(root, "linked"));
    const entry = join(root, "linked", ".git");
    writeFileSync(entry, `gitdir: ${gitDir}\n`);

    expect(readGitMetadata(entry)).toEqual({ gitDir, commonDir });
  });
});
