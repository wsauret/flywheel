// Whole-file agent assets carry no id granularity, so the first root that holds
// the file shadows the whole file. Callers order roots highest precedence first:
// the project overlay, then the user overlay, then the bundled source tree.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { resolveDefinitionCandidates, shouldLogDefinitionMasking, type DefinitionCandidate, type DefinitionResolution } from "../definition-resolution.js";
import { Log } from "../../diagnostics/log.js";

const log = Log.create({ service: "agent-asset-loader" });
export interface AgentAssetRoot {
  readonly dir: string;
  readonly layer: "project" | "user" | "bundled";
}

/** What the read of one root's file gave: its text, or the error of a file that is absent or unreadable. */
type AssetRead = { readonly root: AgentAssetRoot; readonly path: string } & ({ readonly raw: string } | { readonly error: unknown });

/** Resolve one whole-file asset without discarding failed or masked sources. */
export function loadAssetResolution(
  roots: readonly AgentAssetRoot[],
  filename: string,
  bundledContent: string,
): DefinitionResolution<string> {
  return resolveAssetReads(roots.map((root): AssetRead => {
    const path = join(root.dir, filename);
    try {
      return { root, path, raw: readFileSync(path, "utf-8") };
    } catch (error) {
      return { root, path, error };
    }
  }), filename, bundledContent);
}

/** `loadAssetResolution` for a caller on an event loop that no file call may block. */
export async function readAssetResolution(
  roots: readonly AgentAssetRoot[],
  filename: string,
  bundledContent: string,
): Promise<DefinitionResolution<string>> {
  return resolveAssetReads(await Promise.all(roots.map(async (root): Promise<AssetRead> => {
    const path = join(root.dir, filename);
    return readFile(path, "utf-8").then((raw) => ({ root, path, raw }), (error: unknown) => ({ root, path, error }));
  })), filename, bundledContent);
}

function resolveAssetReads(reads: readonly AssetRead[], filename: string, bundledContent: string): DefinitionResolution<string> {
  const candidates: DefinitionCandidate<string>[] = [];
  for (const read of reads) {
    const { root, path } = read;
    if ("raw" in read) {
      candidates.push({
        kind: "valid",
        source: { path, layer: root.layer, identity: createHash("sha256").update(read.raw).digest("hex") },
        value: read.raw,
      });
    } else {
      const { error } = read;
      const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      if (code !== "ENOENT") candidates.push({ kind: "rejected", source: { path, layer: root.layer }, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  if (!candidates.some((candidate) => candidate.source.layer === "bundled")) {
    candidates.push({ kind: "valid", source: { path: `manifest:${filename}`, layer: "bundled", identity: createHash("sha256").update(bundledContent).digest("hex") }, value: bundledContent });
  }
  const resolution = resolveDefinitionCandidates("system-prompt", filename.replace(/\.md$/u, ""), filename, candidates);
  const bundledFailure = candidates.find((candidate) => candidate.kind === "rejected" && candidate.source.layer === "bundled");
  if (bundledFailure?.kind === "rejected") throw new Error(`Bundled asset ${bundledFailure.source.path}: ${bundledFailure.reason}`);
  for (const diagnostic of resolution.diagnostics) {
    if (diagnostic.kind === "masking" && shouldLogDefinitionMasking(diagnostic)) log.warn("system prompt override masks bundled definition", { winner: diagnostic.winner.path, bundled: diagnostic.displaced.path });
  }
  return resolution;
}
