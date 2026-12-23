import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Schema } from "effect"
import type { ScenarioContext, ScenarioResult } from "../scenarios/scenario-context.js"

const DriverManifest = Schema.Struct({
  sourceRevision: Schema.NonEmptyString,
  sourceRoot: Schema.NonEmptyString,
  entrypoint: Schema.NonEmptyString,
  driverSha256: Schema.NonEmptyString,
  archiveSha256: Schema.NonEmptyString,
  archivePath: Schema.NonEmptyString,
  releaseTag: Schema.NonEmptyString,
  files: Schema.Array(Schema.Struct({ path: Schema.NonEmptyString, sha256: Schema.NonEmptyString })),
})

/** Validates the published measurement source, archive, and every declared driver dependency. */
export function readRevisionDriver(manifestPath: string, releaseTag: string) {
  const manifest = Schema.decodeUnknownSync(DriverManifest)(JSON.parse(readFileSync(manifestPath, "utf8")))
  if (manifest.releaseTag !== releaseTag) throw new Error("published driver does not match the measured release tag")
  if (createHash("sha256").update(readFileSync(manifest.archivePath)).digest("hex") !== manifest.archiveSha256) throw new Error("baseline archive hash changed")
  if (createHash("sha256").update(readFileSync(manifest.entrypoint)).digest("hex") !== manifest.driverSha256) throw new Error("revision-matched driver hash changed")
  for (const file of manifest.files) {
    if (createHash("sha256").update(readFileSync(file.path)).digest("hex") !== file.sha256) throw new Error(`revision-matched driver dependency changed: ${file.path}`)
  }
  return manifest
}

const Result = Schema.Struct({
  metrics: Schema.Record(Schema.String, Schema.Number),
  failures: Schema.Array(Schema.String),
})

/** Runs a revision-matched old client in its own Bun process. An absent or changed driver is unavailable evidence, never a candidate-client fallback.
 * perf-gate caches the published driver from its release tag. */
export async function runRevisionDriver(context: ScenarioContext, scenario: "runner-reconciliation"): Promise<ScenarioResult> {
  const manifestPath = process.env.FLYWHEEL_RELEASE_PUBLISHED_DRIVER
  if (!manifestPath) return { metrics: {}, failures: ["revision-matched baseline driver manifest is required (FLYWHEEL_RELEASE_PUBLISHED_DRIVER)"] }
  const releaseTag = process.env.FLYWHEEL_RELEASE_PUBLISHED_TAG
  if (!releaseTag) return { metrics: {}, failures: ["published revision driver requires FLYWHEEL_RELEASE_PUBLISHED_TAG"] }
  const manifest = readRevisionDriver(manifestPath, releaseTag)
  writeFileSync(join(context.evidenceDir, "driver-identity.json"), `${JSON.stringify(manifest, null, 2)}\n`)
  const input = join(context.evidenceDir, "driver-input.json")
  const output = join(context.evidenceDir, "driver-result.json")
  const { timeline: _timeline, ...serializable } = context
  writeFileSync(input, JSON.stringify({ scenario, context: serializable, output }))
  const child = Bun.spawn([process.execPath, "--conditions=browser", manifest.entrypoint, input], {
    cwd: manifest.sourceRoot, env: { ...process.env, ...context.environment },
    stdin: "ignore", stdout: "inherit", stderr: "inherit", windowsHide: true,
  })
  const code = await child.exited
  if (code !== 0) return { metrics: {}, failures: [`revision-matched driver exited ${code}`] }
  const result = Schema.decodeUnknownSync(Result)(JSON.parse(readFileSync(output, "utf8")))
  return { metrics: result.metrics, failures: [...result.failures] }
}
