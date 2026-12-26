import { Schema } from "effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { abortableSleep } from "../../../../infra/timing/abort.js"
import { imageNameOf } from "../account/account-objects.js"
import type { AwsClient } from "../aws/aws-client.js"
import { unlessAbsent } from "../aws/aws-error.js"
import { listMachines } from "../aws/machines.js"

const log = Log.create({ service: "cloud-agents" })

/** How many versions that machines can start from stay. The older ones serve a machine that was requested a moment before
 *  the active version changed, and one whose request is repeated after a crash. */
const KEPT_VERSIONS = 3
/** A deletion took 1 to 1.6 s. */
const DELETION_POLL_MS = 1_000
const DELETION_POLLS = 60

const VersionPageSchema = Schema.Struct({
  items: Schema.Array(Schema.Struct({ imageVersion: Schema.String, state: Schema.String, codeArtifact: Schema.Struct({ uri: Schema.optionalKey(Schema.String) }) })),
  nextToken: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
type ImageVersion = typeof VersionPageSchema.Type["items"][number]
const NothingSchema = Schema.Struct({})

interface DeletionWait {
  readonly signal: AbortSignal
  readonly sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined
}

/** Every version of an image, or none for an image that AWS does not have. */
export async function listVersions(aws: AwsClient, arn: string): Promise<readonly ImageVersion[]> {
  const versions: ImageVersion[] = []
  for (let next: string | null | undefined; ;) {
    const page = await unlessAbsent((): Promise<typeof VersionPageSchema.Type> => aws.lambda("ListMicrovmImageVersions", "GET", ["microvm-images", arn, "versions"], VersionPageSchema, { query: { maxResults: "50", ...(next ? { nextToken: next } : {}) } }), "ResourceNotFoundException")
    versions.push(...page?.items ?? [])
    if (!page?.nextToken) return versions
    next = page.nextToken
  }
}

/** Makes room for a new version, because AWS holds at most 50 of each image. The active version, the newest ones that
 *  machines can start from, and each one that a machine still runs stay. AWS deletes one version at a time, and refuses
 *  a new one meanwhile, so it waits for each deletion. A failure of AWS ends it without an error, because the build of the
 *  new version then says itself what is wrong. */
export async function deleteOldVersions(aws: AwsClient, arn: string, active: string | undefined, { signal, sleep = abortableSleep }: DeletionWait): Promise<void> {
  const image = imageNameOf(arn)
  try {
    const ended = (await listVersions(aws, arn)).filter(({ state }) => state === "SUCCESSFUL" || state === "FAILED")
      .toSorted((left, right) => Number(right.imageVersion) - Number(left.imageVersion))
    const kept = new Set([active, ...ended.filter(({ state }) => state === "SUCCESSFUL").slice(0, KEPT_VERSIONS).map(({ imageVersion }) => imageVersion)])
    const old = ended.filter(({ imageVersion }) => !kept.has(imageVersion))
    if (old.length === 0) return
    const used = new Set((await listMachines(aws, arn)).filter(({ state }) => state !== "TERMINATED").map(({ imageVersion }) => imageVersion))
    const unused = old.filter(({ imageVersion }) => !used.has(imageVersion))
    for (const { imageVersion } of unused) {
      await unlessAbsent(() => aws.lambda("DeleteMicrovmImageVersion", "DELETE", ["microvm-images", arn, "versions", imageVersion], NothingSchema), "ResourceNotFoundException")
      for (let polls = 0; polls < DELETION_POLLS && (await listVersions(aws, arn)).some(({ state }) => state === "DELETING"); polls += 1) await sleep(DELETION_POLL_MS, signal)
    }
    log.info("old machine image versions deleted", { image, deleted: unused.length, used: old.length - unused.length })
  } catch (error) {
    signal.throwIfAborted()
    log.warn("old machine image versions were not all deleted", { image, error: errorMessage(error) })
  }
}
