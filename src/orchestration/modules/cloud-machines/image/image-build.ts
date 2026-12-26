import { randomBytes } from "node:crypto"
import { Schema } from "effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { redactSecrets } from "../../../../infra/redact-secrets.js"
import { abortableSleep } from "../../../../infra/timing/abort.js"
import { BUILD_ROLE, bucketName, imageTags, INSTALLATION_TAG, logGroupOf, OWN_TAG, roleArn } from "../account/account-objects.js"
import { MACHINE_MEMORY_MIB } from "../account/machine-price.js"
import type { AwsClient } from "../aws/aws-client.js"
import { AwsError, isRefusal, unlessAbsent } from "../aws/aws-error.js"
import { MACHINE_PORT } from "../machines.js"
import type { ImageStore, StoredBuild } from "./image-store.js"
import type { ImageInputs } from "./refresh-rule.js"

const log = Log.create({ service: "cloud-machines" })

const POLL_MS = 5_000
const OUTAGE_POLL_MS = 30_000
const LOG_EVENTS = 200
const MAX_LOG_CHARS = 16_000

export const AwsImageSchema = Schema.Struct({
  imageArn: Schema.String,
  name: Schema.String,
  /** CREATING, CREATED, CREATE_FAILED, and the same of UPDATE and DELETE. */
  state: Schema.String,
  tags: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
})
export type AwsImage = typeof AwsImageSchema.Type
const StartedVersionSchema = Schema.Struct({ imageVersion: Schema.String })
const VersionSchema = Schema.Struct({ state: Schema.String, stateReason: Schema.optionalKey(Schema.NullOr(Schema.String)) })
const VersionPageSchema = Schema.Struct({
  items: Schema.Array(Schema.Struct({ imageVersion: Schema.String, codeArtifact: Schema.Struct({ uri: Schema.optionalKey(Schema.String) }) })),
  nextToken: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const LogStreamsSchema = Schema.Struct({ logStreams: Schema.Array(Schema.Struct({ logStreamName: Schema.String, lastEventTimestamp: Schema.optionalKey(Schema.Number) })) })
const LogEventsSchema = Schema.Struct({ events: Schema.Array(Schema.Struct({ message: Schema.String })), nextBackwardToken: Schema.optionalKey(Schema.String) })

/** What a caller sends to a build: one zip archive with a Dockerfile at its root, and what it was made from. The
 *  container must answer the provider's ready, validate, and run hooks on `MACHINE_PORT`. */
export interface ImageArchive {
  readonly file: Blob
  readonly inputs: ImageInputs
}

export interface ImageTarget {
  readonly account: string
  readonly arn: string
  readonly name: string
  readonly installation: string
  readonly projectRoot: string
}

export interface ImageBuildPorts {
  readonly aws: AwsClient
  readonly store: ImageStore
  /** Stops the wait for a build. The build itself continues at AWS, and `followBuild` finds it again. */
  readonly signal: AbortSignal
  readonly now?: () => number
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/** Uploads the archive, starts its build, and follows it to its end, which it records in the store. It rejects when
 *  the build could not start, which is then the recorded failure, or when it could not be followed, which leaves it
 *  recorded as running. An outage of the network or of AWS ends neither. The caller allows one build at a time for each image. */
export async function buildImage(ports: ImageBuildPorts, target: ImageTarget, archive: ImageArchive): Promise<void> {
  const { aws, store } = ports
  const now = ports.now ?? Date.now
  // 256 random bits, because a setup script of another project runs with the role that can read this address.
  const build: StoredBuild = { upload: `${randomBytes(32).toString("hex")}.zip`, inputs: archive.inputs, startedAt: now(), phase: "uploading" }
  await store.update(target.arn, (image) => ({ projectRoot: target.projectRoot, ...(image?.active === undefined ? {} : { active: image.active }), build }))
  try {
    await aws.upload(bucketName(target.account, aws.region), build.upload, archive.file)
  } catch (error) {
    // A stop of Flywheel leaves the record, from which the next start knows of the upload.
    if (!ports.signal.aborted) await endBuild(ports, target, build, { kind: "failed", reason: errorMessage(error) })
    throw error
  }
  await store.update(target.arn, (image) => image && { ...image, build: { ...build, phase: "building" } })
  await followBuild(ports, target)
}

/** Follows the recorded build to its end, also one that an earlier process of Flywheel started. */
export async function followBuild(ports: ImageBuildPorts, target: ImageTarget): Promise<void> {
  const { aws, store, signal, sleep = abortableSleep } = ports
  const build = store.images().get(target.arn)?.build
  if (build === undefined) return
  if (build.phase === "uploading") {
    await endBuild(ports, target, build, { kind: "failed", reason: "Flywheel stopped during the upload." })
    return
  }
  let version = build.version
  if (version === undefined) {
    try {
      version = await throughOutage(ports, target, async () => await findVersion(aws, target, build) ?? await startVersion(aws, target, build))
    } catch (error) {
      // After any other failure the build can have started, so its record stays.
      const refused = error instanceof AwsError && ["refused", "permission-missing", "quota-exceeded"].includes(error.failure.kind)
      if (refused && !signal.aborted) await endBuild(ports, target, build, { kind: "failed", reason: errorMessage(error) })
      throw error
    }
    const started = { ...build, version }
    await store.update(target.arn, (image) => image && { ...image, build: started })
    log.info("machine image build started", { image: target.name, version })
  }
  for (;;) {
    const found = await throughOutage(ports, target, () => unlessAbsent(() => aws.lambda("GetMicrovmImageVersion", "GET", ["microvm-images", target.arn, "versions", version], VersionSchema), "ResourceNotFoundException"))
    const { state, stateReason } = found ?? { state: "DELETED", stateReason: "The image was deleted during its build." }
    if (state === "SUCCESSFUL") {
      await endBuild(ports, target, build, { kind: "ready", version })
      return
    }
    if (state !== "PENDING" && state !== "IN_PROGRESS") {
      const buildLog = await readBuildLog(aws, target.name, version)
      await endBuild(ports, target, build, { kind: "failed", reason: redactSecrets(stateReason ?? `AWS ended the build with the state ${state}.`), ...(buildLog === undefined ? {} : { log: buildLog }) })
      return
    }
    await sleep(POLL_MS, signal)
  }
}

/** Repeats `work` while AWS cannot be reached. The build continues at AWS meanwhile, for example while the computer
 *  sleeps, and nothing else would look at it again. */
async function throughOutage<T>({ signal, sleep = abortableSleep }: ImageBuildPorts, target: ImageTarget, work: () => Promise<T>): Promise<T> {
  for (let failures = 0; ; failures += 1) {
    try {
      return await work()
    } catch (error) {
      if (!(error instanceof AwsError) || (error.failure.kind !== "service-fault" && error.failure.kind !== "throttled")) throw error
      if (failures === 0) log.warn("machine image build waits for AWS", { image: target.name, error: error.message })
      await sleep(OUTAGE_POLL_MS, signal)
    }
  }
}

type BuildEnd = { readonly kind: "ready"; readonly version: string } | { readonly kind: "failed"; readonly reason: string; readonly log?: string }

async function endBuild(ports: ImageBuildPorts, target: ImageTarget, build: StoredBuild, end: BuildEnd): Promise<void> {
  const at = (ports.now ?? Date.now)()
  const { aws, store } = ports
  try {
    await aws.s3("DeleteObject", "DELETE", [bucketName(target.account, aws.region), build.upload])
  } catch (error) {
    ports.signal.throwIfAborted()
    // The build's result does not depend on it, and the bucket's expiry deletes the upload after a day.
    log.warn("machine image upload was not deleted", { image: target.name, error: errorMessage(error) })
  }
  await store.update(target.arn, (image) => ({
    projectRoot: target.projectRoot,
    ...(end.kind === "ready"
      ? { active: { version: end.version, inputs: build.inputs, builtAt: at } }
      : { ...(image?.active === undefined ? {} : { active: image.active }), failure: { at, reason: end.reason, ...(end.log === undefined ? {} : { log: end.log }) } }),
  }))
  const fields = { image: target.name, outcome: end.kind, durationMs: at - build.startedAt, uploadOnly: build.phase === "uploading" }
  if (end.kind === "ready") log.info("machine image build ended", { ...fields, version: end.version })
  else log.warn("machine image build ended", { ...fields, logChars: end.log?.length ?? 0 })
}

export const readImage = (aws: AwsClient, arn: string): Promise<AwsImage | undefined> =>
  unlessAbsent(() => aws.lambda("GetMicrovmImage", "GET", ["microvm-images", arn], AwsImageSchema), "ResourceNotFoundException")

/** Requests the build. An image exists after its first build, also after a failed one, and is then updated. */
async function startVersion(aws: AwsClient, target: ImageTarget, build: StoredBuild): Promise<string> {
  const image = await readImage(aws, target.arn)
  if (image !== undefined && (image.tags?.[OWN_TAG.key] !== OWN_TAG.value || image.tags[INSTALLATION_TAG] !== target.installation)) {
    throw new AwsError({ kind: "refused", permission: "lambda:UpdateMicrovmImage", status: 0, code: "NotOurs", detail: `The image ${target.name} exists, but this installation of Flywheel did not make it.` })
  }
  const settings = {
    clientToken: build.upload.slice(0, 64),
    baseImageArn: `arn:aws:lambda:${aws.region}:aws:microvm-image:al2023-1`,
    buildRoleArn: roleArn(target.account, BUILD_ROLE),
    codeArtifact: { uri: uploadUri(target.account, aws.region, build) },
    cpuConfigurations: [{ architecture: "ARM_64" }],
    resources: [{ minimumMemoryInMiB: MACHINE_MEMORY_MIB }],
    additionalOsCapabilities: ["ALL"],
    hooks: {
      port: MACHINE_PORT,
      microvmHooks: { run: "ENABLED", runTimeoutInSeconds: 5 },
      microvmImageHooks: { ready: "ENABLED", readyTimeoutInSeconds: 300, validate: "ENABLED", validateTimeoutInSeconds: 900 },
    },
  }
  try {
    const { imageVersion } = image === undefined
      ? await aws.lambda("CreateMicrovmImage", "POST", ["microvm-images"], StartedVersionSchema, { body: { ...settings, name: target.name, tags: imageTags(target.installation, target.projectRoot) } })
      : await aws.lambda("UpdateMicrovmImage", "PUT", ["microvm-images", target.arn], StartedVersionSchema, { body: settings })
    return imageVersion
  } catch (error) {
    // AWS refuses a repeated request while the build of the first one runs, also with the same client token.
    const version = isRefusal(error, "ConflictException", "ValidationException") ? await findVersion(aws, target, build) : undefined
    if (version === undefined) throw error
    return version
  }
}

const uploadUri = (account: string, region: string, build: StoredBuild): string => `s3://${bucketName(account, region)}/${build.upload}`

/** The version that was built from this upload, if AWS received the request for it. */
async function findVersion(aws: AwsClient, target: ImageTarget, build: StoredBuild): Promise<string | undefined> {
  const uri = uploadUri(target.account, aws.region, build)
  for (let next: string | null | undefined; ;) {
    const page = await unlessAbsent((): Promise<typeof VersionPageSchema.Type> => aws.lambda("ListMicrovmImageVersions", "GET", ["microvm-images", target.arn, "versions"], VersionPageSchema, { query: { maxResults: "50", ...(next ? { nextToken: next } : {}) } }), "ResourceNotFoundException")
    const found = page?.items.find(({ codeArtifact }) => codeArtifact.uri === uri)
    if (found !== undefined || !page?.nextToken) return found?.imageVersion
    next = page.nextToken
  }
}

/** The end of the build's log without the secrets that a setup script can print, or undefined when it cannot be read,
 *  which does not hide that the build failed. */
async function readBuildLog(aws: AwsClient, name: string, version: string): Promise<string | undefined> {
  const logGroupName = logGroupOf(name)
  try {
    // A stream's name starts with its version. The container build has one, and each test start of the image one more.
    const { logStreams } = await aws.logs("DescribeLogStreams", { logGroupName, logStreamNamePrefix: `${version}/` }, LogStreamsSchema)
    const parts: string[] = []
    for (const { logStreamName } of logStreams.toSorted((left, right) => (left.lastEventTimestamp ?? 0) - (right.lastEventTimestamp ?? 0))) {
      for (let token: string | undefined; ;) {
        const { events, nextBackwardToken }: typeof LogEventsSchema.Type = await aws.logs("GetLogEvents", { logGroupName, logStreamName, limit: LOG_EVENTS, startFromHead: false, ...(token === undefined ? {} : { nextToken: token }) }, LogEventsSchema)
        parts.push(...events.map(({ message }) => message.trimEnd()))
        // A page can be empty although older events exist. Only a repeated token states the start of the stream.
        if (events.length > 0 || nextBackwardToken === undefined || nextBackwardToken === token) break
        token = nextBackwardToken
      }
    }
    // The cut comes last, because the rest of a cut secret is not recognized.
    return parts.length === 0 ? undefined : redactSecrets(parts.join("\n")).slice(-MAX_LOG_CHARS)
  } catch (error) {
    log.warn("machine image build log could not be read", { image: name, version, error: errorMessage(error) })
    return undefined
  }
}
