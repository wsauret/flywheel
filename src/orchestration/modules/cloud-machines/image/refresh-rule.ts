import { Schema } from "effect"

/** What decides whether an image still fits its project. The caller computes the digests. */
export const ImageInputsSchema = Schema.Struct({
  /** Digest of the setup script. */
  setupScript: Schema.String,
  /** Digest of the files that state the project's dependencies. */
  dependencyFiles: Schema.String,
  /** Version of the pinned Bun runtime that runs the tool host. */
  runtime: Schema.String,
  /** The commit of the project's files in the image. */
  commit: Schema.String,
})
export type ImageInputs = typeof ImageInputsSchema.Type

export type RefreshReason = "setup-script" | "dependency-files" | "runtime" | "bytes" | "commits" | "age"

const MAX_DIFFERENCE_BYTES = 5 * 1_024 * 1_024
const MAX_DIFFERENCE_COMMITS = 50
const MAX_AGE_MS = 72 * 60 * 60_000

/** Why the image must be built again, or nothing while it fits (PI-CLOUD-003). `difference` is what the project has
 *  and the image's commit does not have. */
export function refreshReasons(
  image: { readonly inputs: ImageInputs; readonly builtAt: number },
  project: Omit<ImageInputs, "commit"> & { readonly difference: { readonly bytes: number; readonly commits: number } },
  now: number,
): readonly RefreshReason[] {
  const { bytes, commits } = project.difference
  const reasons: RefreshReason[] = []
  if (image.inputs.setupScript !== project.setupScript) reasons.push("setup-script")
  if (image.inputs.dependencyFiles !== project.dependencyFiles) reasons.push("dependency-files")
  if (image.inputs.runtime !== project.runtime) reasons.push("runtime")
  if (bytes > MAX_DIFFERENCE_BYTES) reasons.push("bytes")
  if (commits > MAX_DIFFERENCE_COMMITS) reasons.push("commits")
  if (now - image.builtAt > MAX_AGE_MS) reasons.push("age")
  return reasons
}
