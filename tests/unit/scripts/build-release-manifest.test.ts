/** The release manifest is the whole public update contract: what a client
 *  downloads, from where, and what bytes it must be. So the emitter refuses
 *  anything it cannot state exactly - an archive it has no checksum for, a
 *  checksum stated twice, an archive that is not one of the release targets, or a
 *  target that was not built. */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeReleaseManifest } from "../../../scripts/build-release-manifest.js";
import { CLAUDE_PLUGIN_ARCHIVE, RELEASE_TARGETS, VSCODE_EXTENSION_PACKAGE } from "../../../scripts/release-contract.js";
import { platformAssetName, selectReleaseAsset } from "../../../src/infra/update/release-manifest.js";

const VERSION = "1.4.2";
const REPOSITORY = "wsauret/flywheel";

interface Archive {
  readonly name: string;
  readonly bytes: string;
}
function archives(): readonly Archive[] {
  return RELEASE_TARGETS.map((target) => ({ name: `flywheel-${target}.tar.gz`, bytes: `payload of ${target}` }));
}
/** Every checksummed asset: the archives, and the Claude plugin and the VS Code extension, which release.json leaves out. */
function checksummed(): readonly Archive[] {
  return [...archives(), { name: CLAUDE_PLUGIN_ARCHIVE, bytes: "plugin payload" }, { name: VSCODE_EXTENSION_PACKAGE, bytes: "extension payload" }];
}

function digest(bytes: string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function withDist(run: (distDir: string) => Promise<void>, options: { readonly built?: readonly Archive[]; readonly checksums?: readonly Archive[] } = {}): Promise<void> {
  const distDir = mkdtempSync(join(tmpdir(), "flywheel-release-"));
  try {
    const built = options.built ?? checksummed();
    for (const archive of built) writeFileSync(join(distDir, archive.name), archive.bytes);
    const lines = (options.checksums ?? built).map((archive) => `${digest(archive.bytes)}  ${archive.name}`);
    writeFileSync(join(distDir, "SHASUMS256.txt"), `${lines.join("\n")}\n`);
    await run(distDir);
  } finally {
    rmSync(distDir, { recursive: true, force: true });
  }
}

function compose(distDir: string): Promise<string> {
  return composeReleaseManifest({ distDir, repository: REPOSITORY, version: VERSION });
}

describe("the release manifest", () => {
  test("publishes exactly the archives that clients can select, with their immutable URLs, sizes and digests", async () => {
    await withDist(async (distDir) => {
      const manifest = await compose(distDir);
      const assets = archives().map(({ name, bytes }) => ({
        name,
        url: `https://github.com/${REPOSITORY}/releases/download/v${VERSION}/${name}`,
        size: Buffer.byteLength(bytes),
        sha256: digest(bytes),
      }));
      expect(JSON.parse(manifest)).toMatchObject({ version: VERSION, tag: `v${VERSION}`, assets });

      for (const [index, target] of RELEASE_TARGETS.entries()) {
        const assetName = platformAssetName(target);
        expect(assetName).toBe(`flywheel-${target}.tar.gz`);
        const selected = selectReleaseAsset(manifest, { assetName });
        expect(selected.version.canonical).toBe(VERSION);
        expect(selected.asset).toMatchObject({ name: assetName, url: assets[index]?.url, sizeBytes: assets[index]?.size, sha256: assets[index]?.sha256 });
      }
      expect(() => selectReleaseAsset(manifest, { assetName: platformAssetName("freebsd-x64") })).toThrow("publishes no flywheel-freebsd-x64.tar.gz");
    });
  });

  test("refuses an archive the checksum file does not state", async () => {
    await withDist(
      async (distDir) => { await expect(compose(distDir)).rejects.toThrow(/SHASUMS256/); },
      { checksums: checksummed().slice(1) },
    );
  });

  test("refuses a checksum stated twice", async () => {
    await withDist(
      async (distDir) => { await expect(compose(distDir)).rejects.toThrow(/twice/); },
      { checksums: [...checksummed(), archives()[0] ?? (() => { throw new Error("release fixture needs an archive") })()] },
    );
  });

  test("refuses a target that was not built", async () => {
    await withDist(
      async (distDir) => { await expect(compose(distDir)).rejects.toThrow(/flywheel-linux-x64\.tar\.gz/); },
      { built: checksummed().filter((archive) => !archive.name.includes("linux-x64")), checksums: checksummed() },
    );
  });

  test("refuses an archive that is not one of the five published targets", async () => {
    await withDist(
      async (distDir) => { await expect(compose(distDir)).rejects.toThrow(/flywheel-linux-riscv64\.tar\.gz/); },
      { checksums: [...checksummed(), { name: "flywheel-linux-riscv64.tar.gz", bytes: "surprise" }] },
    );
  });

  test("refuses an archive whose bytes are not the ones the checksum states", async () => {
    await withDist(
      async (distDir) => { await expect(compose(distDir)).rejects.toThrow(/digest/); },
      { built: checksummed(), checksums: checksummed().map((archive, index) => (index === 0 ? { ...archive, bytes: "other" } : archive)) },
    );
  });
});
