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

/** A launch can also discover that AWS no longer has the image. */
export const RefreshReasonSchema = Schema.Literals(["setup-script", "dependency-files", "recipe", "missing"])
export type RefreshReason = typeof RefreshReasonSchema.Type

const HOUR_MS = 60 * 60_000
/** A build of the same inputs can succeed later, for example when a download did not answer. */
const SAME_INPUTS_MS = 24 * HOUR_MS

/** Why the build inputs no longer fit the project, or nothing when a launch needs only the latest files (PI-CLOUD-003). */
export function refreshReasons(image: ImageInputs, project: Pick<ImageInputs, "setupScript" | "dependencyFiles" | "recipe">): readonly RefreshReason[] {
  const reasons: RefreshReason[] = []
  if (image.setupScript !== project.setupScript) reasons.push("setup-script")
  if (image.dependencyFiles !== project.dependencyFiles) reasons.push("dependency-files")
  if (image.recipe !== project.recipe) reasons.push("recipe")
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
  return inputs === undefined || refreshReasons(failure.inputs, inputs).length > 0
}
