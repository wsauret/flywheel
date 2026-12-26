/** Finds the tool host that this build sends to a cloud machine (ARCH-TOOLS-093). */

import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Schema } from "effect"
import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { flywheelCacheDirectory, runningSourceSnapshot, runsThroughBun, sourceSnapshotHome } from "../../../../infra/platform/cli-subprocess.js"
import { nativeAssetDir } from "../../../../infra/platform/native-assets.js"

/** The files of the tool host in a build's native directory. */
export const TOOL_HOST_ARCHIVE = "flywheel-tool-host.tgz"
export const TOOL_HOST_MANIFEST = "flywheel-tool-host.json"
/** The platform of every cloud machine. */
export const TOOL_HOST_PLATFORM = "linux-arm64"

const BUILD_TIMEOUT_MS = 300_000

const ToolHostManifestSchema = Schema.Struct({
  /** Names the build, on the machine too: it is the name of the directory that holds the unpacked archive. */
  digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{16}$/)),
  /** The SHA-256 of the archive. */
  sha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  bytes: Schema.Int,
  /** The version of the Bun runtime that the build runs on, which the machine image pins. */
  runtime: Schema.NonEmptyString,
})
export type ToolHostManifest = typeof ToolHostManifestSchema.Type

export interface ToolHostBundle extends ToolHostManifest {
  /** The archive on this computer. */
  readonly path: string
}

let found: Promise<ToolHostBundle> | undefined

/** The tool host of this build, found at its first use. A packaged build carries it. A source run builds it from the tree
 *  that it runs, once for each source snapshot (ARCH-DISTRIBUTION-030). A failure is not kept. */
export function toolHostBundle(run: OwnedCommandRunner): Promise<ToolHostBundle> {
  found ??= findBundle(run).catch((error: unknown) => {
    found = undefined
    throw error
  })
  return found
}

async function findBundle(run: OwnedCommandRunner): Promise<ToolHostBundle> {
  if (!runsThroughBun(process.execPath)) return await readBundle(nativeAssetDir())
  const snapshot = runningSourceSnapshot()
  // Inside the snapshot, so the sweep that removes a snapshot removes its build too.
  const directory = snapshot === undefined ? join(flywheelCacheDirectory(), "tool-host") : join(sourceSnapshotHome(snapshot.checkout), snapshot.digest, "tool-host")
  // A snapshot never changes, so its build stands. A checkout can change under a process that runs from it.
  const built = snapshot === undefined ? undefined : await readBundle(directory).catch(() => undefined)
  if (built) return built
  const script = resolve(fileURLToPath(new URL("../../../../../scripts/build-tool-host.ts", import.meta.url)))
  const result = await run([process.execPath, "run", script, `--out=${directory}`], { timeoutMs: BUILD_TIMEOUT_MS })
  if (result.timedOut || result.exitCode !== 0) throw new Error(`The tool host for cloud machines could not be built: ${result.timedOut ? "the build timed out" : result.stderr.trim()}`)
  return await readBundle(directory)
}

/** Reads the bundle in `directory` and proves that the archive is the one that its manifest names. */
export async function readBundle(directory: string): Promise<ToolHostBundle> {
  const path = join(directory, TOOL_HOST_ARCHIVE)
  const manifest = Schema.decodeUnknownSync(ToolHostManifestSchema)(JSON.parse(await readFile(join(directory, TOOL_HOST_MANIFEST), "utf8")))
  if (createHash("sha256").update(await readFile(path)).digest("hex") !== manifest.sha256) throw new Error(`The tool host for cloud machines at ${path} is not the file that its manifest names.`)
  return { ...manifest, path }
}
