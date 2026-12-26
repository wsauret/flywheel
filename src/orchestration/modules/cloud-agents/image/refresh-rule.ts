import { Schema } from "effect"

/** What decides whether an image still fits its project. */
export const ImageInputsSchema = Schema.Struct({
  /** Digest of the setup script. */
  setupScript: Schema.String,
  /** Digest of the files that state the project's dependencies. */
  dependencyFiles: Schema.String,
  /** Digest of how Flywheel makes a machine: its tool host, its runtime, and its programs. */
  recipe: Schema.String,
  /** The capture of the project's files in the image. */
  commit: Schema.String,
  /** The project's own commit under it, which every work tree of the project holds. */
  head: Schema.String,
  /** The files of the image that no model gets, each with the id that Git gives to its exact bytes. The log of the build
   *  can hold their values, so a model gets the log only while they are the same (PI-CLOUD-025). They decide nothing about
   *  the fit. Absent from an image that an earlier build of Flywheel made. */
  privateFiles: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})
export type ImageInputs = typeof ImageInputsSchema.Type

/** `missing` is an image that AWS does not have any more, which a start of a machine finds. The others come from
 *  `refreshReasons`. */
export const RefreshReasonSchema = Schema.Literals(["setup-script", "dependency-files", "recipe", "bytes", "commits", "age", "missing"])
export type RefreshReason = typeof RefreshReasonSchema.Type

const MAX_DIFFERENCE_BYTES = 5 * 1_024 * 1_024
const MAX_DIFFERENCE_COMMITS = 50
const MAX_AGE_MS = 72 * 60 * 60_000
const HOUR_MS = 60 * 60_000
/** A build of the same inputs can succeed later, for example when a download did not answer. */
const SAME_INPUTS_MS = 24 * HOUR_MS

/** Why the image must be built again, or nothing while it fits (PI-CLOUD-003). `difference` is what the project has
 *  and the image's commit does not have. */
export function refreshReasons(
  image: { readonly inputs: ImageInputs; readonly builtAt: number },
  project: Omit<ImageInputs, "commit" | "head"> & { readonly difference: { readonly bytes: number; readonly commits: number } },
  now: number,
): readonly RefreshReason[] {
  const { bytes, commits } = project.difference
  const reasons: RefreshReason[] = []
  if (image.inputs.setupScript !== project.setupScript) reasons.push("setup-script")
  if (image.inputs.dependencyFiles !== project.dependencyFiles) reasons.push("dependency-files")
  if (image.inputs.recipe !== project.recipe) reasons.push("recipe")
  if (bytes > MAX_DIFFERENCE_BYTES) reasons.push("bytes")
  if (commits > MAX_DIFFERENCE_COMMITS) reasons.push("commits")
  if (now - image.builtAt > MAX_AGE_MS) reasons.push("age")
  return reasons
}

/** Whether a background build may follow one that failed, because each launch asks for one. It answers no for an hour,
 *  then yes when what the setup installs from changed, and yes after a day in any case. `readInputs` reads the project,
 *  which takes seconds, so it runs at most once an hour too: `lastRead` is when it ran last. */
export async function mayRetry(
  failure: { readonly at: number; readonly inputs?: ImageInputs },
  { now, lastRead = 0, readInputs }: { readonly now: number; readonly lastRead?: number | undefined; readonly readInputs: () => Promise<ImageInputs | undefined> },
): Promise<boolean> {
  if (now - Math.max(failure.at, lastRead) < HOUR_MS) return false
  if (failure.inputs === undefined || now - failure.at >= SAME_INPUTS_MS) return true
  const inputs = await readInputs()
  return inputs === undefined || inputs.setupScript !== failure.inputs.setupScript || inputs.dependencyFiles !== failure.inputs.dependencyFiles || inputs.recipe !== failure.inputs.recipe
}
