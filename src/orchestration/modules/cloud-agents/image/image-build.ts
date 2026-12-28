import { randomBytes } from "node:crypto"
import { Schema } from "effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { redactSecrets } from "../../../../infra/redact-secrets.js"
import { abortableSleep } from "../../../../infra/timing/abort.js"
import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"
import { BUILD_ROLE, bucketName, imageArn, imageNameOf, imageTags, logGroupOf, newImageName, roleArn } from "../account/account-objects.js"
import { MACHINE_MEMORY_MIB } from "../account/machine-price.js"
import type { AwsClient } from "../aws/aws-client.js"
import { AwsError, isRefusal, unlessAbsent } from "../aws/aws-error.js"
import { MACHINE_PORT } from "../aws/machines.js"
import type { ImageStore, StoredBuild, StoredImage } from "./image-store.js"
import { deleteOldVersions, listVersions } from "./image-versions.js"
import type { ImageInputs } from "./refresh-rule.js"

const log = Log.create({ service: "cloud-agents" })

const POLL_MS = 5_000
const OUTAGE_POLL_MS = 30_000
/** AWS does not know the rights of a new cloud identity everywhere at once. In one of six setups a call was refused now
 *  and then for 81 s after another one was permitted. */
const PERMISSION_POLLS = 24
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
const LogStreamsSchema = Schema.Struct({ logStreams: Schema.Array(Schema.Struct({ logStreamName: Schema.String, lastEventTimestamp: Schema.optionalKey(Schema.Number) })) })
const LogEventsSchema = Schema.Struct({ events: Schema.Array(Schema.Struct({ message: Schema.String })), nextBackwardToken: Schema.optionalKey(Schema.String) })

/** What a caller sends to a build: one zip archive with a Dockerfile at its root, and what it was made from. The
 *  container must answer the provider's ready, validate, and run hooks on `MACHINE_PORT`. Its disposal deletes the file,
 *  and can be repeated. */
export interface ImageArchive extends AsyncDisposable {
  readonly file: Blob
  readonly inputs: ImageInputs
}

/** Whose image a build makes. The region is that of the AWS client. */
export interface ImageOwner {
  readonly account: string
  readonly lane: ServeLane
  readonly installation: string
  readonly addressName: string
}
interface ImageTarget extends ImageOwner { readonly arn: string }

export interface ImageBuildPorts {
  readonly aws: AwsClient
  readonly store: ImageStore
  /** Stops the wait for a build. The build itself continues at AWS, and `followBuild` finds it again. */
  readonly signal: AbortSignal
  readonly now?: () => number
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

/** Uploads the archive, starts its build, and follows it to its end, which it records in the store. The project's image
 *  gets a new version, and a project without one, or whose image is gone at AWS, gets an image with a new name. It rejects
 *  when the build could not start, which is then the recorded failure, or when it could not be followed, which leaves it
 *  recorded as running. An outage of the network or of AWS ends neither. The caller allows one build at a time for each project.
 *  `requireConsent` runs right before the upload and throws when the person does not allow it any more. The archive is
 *  disposed of when it is at AWS, because the build then takes minutes. The record of the build and of its result keeps
 *  `attempt`, by which a caller finds them again. */
export async function buildImage(ports: ImageBuildPorts, owner: ImageOwner, archive: ImageArchive, requireConsent: () => void, attempt?: string): Promise<void> {
  const { aws, store } = ports
  const { account, addressName } = owner
  const known = store.imageOf(addressName, { account, region: aws.region })
  // 256 random bits, because a setup script of another project runs with the role that can read this address.
  const upload = `${randomBytes(32).toString("hex")}.zip`
  const startedAt = (ports.now ?? Date.now)()
  let build: StoredBuild = { upload, inputs: archive.inputs, startedAt, phase: "uploading", createsImage: known === undefined, ...(attempt === undefined ? {} : { attempt }) }
  let target: ImageTarget = { ...owner, arn: known?.arn ?? newArn(owner, aws.region) }
  // The name is stored before AWS hears of it, so a crash leaves no image that Flywheel does not know.
  await store.update(target.arn, (image) => ({ projectRoot: addressName, ...(image?.active === undefined ? {} : { active: image.active }), build }))
  try {
    if (known !== undefined) {
      if (await oncePermitted(ports, () => imageLives(aws, known.arn))) await deleteOldVersions(aws, known.arn, known.image.active?.version, ports)
      else {
        const arn = newArn(owner, aws.region)
        build = { ...build, createsImage: true }
        await store.replace(known.arn, arn, { projectRoot: addressName, build })
        target = { ...owner, arn }
      }
    }
    await oncePermitted(ports, async () => {
      requireConsent()
      await aws.upload(bucketName(account, aws.region), upload, archive.file)
    })
    await archive[Symbol.asyncDispose]()
  } catch (error) {
    // A stop of Flywheel leaves the record, from which the next start knows of the upload.
    if (!ports.signal.aborted) await endBuild(ports, target, build, { kind: "failed", reason: errorMessage(error) })
    throw error
  }
  await store.update(target.arn, (image) => image && { ...image, build: { ...build, phase: "building" } })
  await followBuild(ports, owner)
}

const newArn = ({ account, lane }: ImageOwner, region: string): string => imageArn(account, region, newImageName(lane))

/** Whether AWS has the image and does not delete it. */
const imageLives = async (aws: AwsClient, arn: string): Promise<boolean> => (await readImage(aws, arn))?.state.startsWith("DELET") === false

/** Takes the active version from a project's image when AWS has it no more, for example because a person deleted it, and
 *  answers whether it did. The project then has no active image until the next build. An earlier failure goes too, because
 *  it says nothing about the build of a lost image, which would wait for it. */
export async function forgetDeletedVersion({ aws, store }: Pick<ImageBuildPorts, "aws" | "store">, { account, addressName }: Pick<ImageOwner, "account" | "addressName">): Promise<boolean> {
  const known = store.imageOf(addressName, { account, region: aws.region })
  const version = known?.image.active?.version
  if (known === undefined || version === undefined || (await readVersion(aws, known.arn, version))?.state === "SUCCESSFUL") return false
  await store.update(known.arn, (image) => image?.active?.version === version ? { projectRoot: addressName, ...(image.build === undefined ? {} : { build: image.build }) } : image)
  log.info("machine image is gone at aws", { image: imageNameOf(known.arn), version })
  return true
}

/** Follows the recorded build to its end, also one that an earlier process of Flywheel started. */
export async function followBuild(ports: ImageBuildPorts, owner: ImageOwner): Promise<void> {
  const { aws, store, signal, sleep = abortableSleep } = ports
  const known = store.imageOf(owner.addressName, { account: owner.account, region: aws.region })
  const build = known?.image.build
  if (known === undefined || build === undefined) return
  const target: ImageTarget = { ...owner, arn: known.arn }
  const image = imageNameOf(known.arn)
  if (build.phase === "uploading") {
    await endBuild(ports, target, build, { kind: "failed", reason: "Flywheel stopped during the upload.", interrupted: true })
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
    await store.update(target.arn, (stored) => stored && { ...stored, build: started })
    log.info("machine image build started", { image, version })
  }
  for (;;) {
    const found = await throughOutage(ports, target, () => readVersion(aws, target.arn, version))
    const { state, stateReason } = found ?? { state: "DELETED", stateReason: DELETED_MEANWHILE }
    if (state === "SUCCESSFUL") {
      await endBuild(ports, target, build, { kind: "ready", version })
      return
    }
    if (state !== "PENDING" && state !== "IN_PROGRESS") {
      const buildLog = await readBuildLog(aws, image, version)
      await endBuild(ports, target, build, { kind: "failed", inputs: build.inputs, reason: redactSecrets(stateReason ?? `AWS ended the build with the state ${state}.`), ...(buildLog === undefined ? {} : { log: buildLog }) })
      return
    }
    await sleep(POLL_MS, signal)
  }
}

/** Repeats `work` while AWS cannot be reached. The build continues at AWS meanwhile, for example while the computer
 *  sleeps, and nothing else would look at it again. */
async function throughOutage<T>(ports: ImageBuildPorts, target: ImageTarget, work: () => Promise<T>): Promise<T> {
  const { signal, sleep = abortableSleep } = ports
  for (let failures = 0; ; failures += 1) {
    try {
      return await oncePermitted(ports, work)
    } catch (error) {
      if (!(error instanceof AwsError) || (error.failure.kind !== "service-fault" && error.failure.kind !== "throttled")) throw error
      if (failures === 0) log.warn("machine image build waits for AWS", { image: imageNameOf(target.arn), error: error.message })
      await sleep(OUTAGE_POLL_MS, signal)
    }
  }
}

/** Repeats `work` while AWS can still learn of the right that it lacks. */
async function oncePermitted<T>({ signal, sleep = abortableSleep }: ImageBuildPorts, work: () => Promise<T>): Promise<T> {
  for (let polls = 1; ; polls += 1) {
    try {
      return await work()
    } catch (error) {
      if (!(error instanceof AwsError) || error.failure.kind !== "permission-missing" || polls >= PERMISSION_POLLS) throw error
      await sleep(POLL_MS, signal)
    }
  }
}

type BuildEnd = { readonly kind: "ready"; readonly version: string } | { readonly kind: "failed" } & Omit<NonNullable<StoredImage["failure"]>, "at" | "attempt">

async function endBuild(ports: ImageBuildPorts, target: ImageTarget, build: StoredBuild, end: BuildEnd): Promise<void> {
  const at = (ports.now ?? Date.now)()
  const { aws, store } = ports
  try {
    await aws.s3("DeleteObject", "DELETE", [bucketName(target.account, aws.region), build.upload])
  } catch (error) {
    ports.signal.throwIfAborted()
    // The build's result does not depend on it, and the bucket's expiry deletes the upload after a day.
    log.warn("machine image upload was not deleted", { image: imageNameOf(target.arn), error: errorMessage(error) })
  }
  const attempt = build.attempt === undefined ? {} : { attempt: build.attempt }
  const { kind, ...result } = end
  await store.update(target.arn, (image) => ({
    projectRoot: target.addressName,
    ...("version" in result
      ? { active: { version: result.version, inputs: build.inputs, builtAt: at, ...attempt } }
      : { ...(image?.active === undefined ? {} : { active: image.active }), failure: { at, ...result, ...attempt } }),
  }))
  const fields = { image: imageNameOf(target.arn), outcome: kind, durationMs: at - build.startedAt, uploadOnly: build.phase === "uploading" }
  if (end.kind === "ready") log.info("machine image build ended", { ...fields, version: end.version })
  else log.warn("machine image build ended", { ...fields, logChars: end.log?.length ?? 0 })
}

export const readImage = (aws: AwsClient, arn: string): Promise<AwsImage | undefined> =>
  unlessAbsent(() => aws.lambda("GetMicrovmImage", "GET", ["microvm-images", arn], AwsImageSchema), "ResourceNotFoundException")

const DELETED_MEANWHILE = "The image was deleted during its build."

const readVersion = (aws: AwsClient, arn: string, version: string): Promise<typeof VersionSchema.Type | undefined> =>
  unlessAbsent(() => aws.lambda("GetMicrovmImageVersion", "GET", ["microvm-images", arn, "versions", version], VersionSchema), "ResourceNotFoundException")

/** Requests the build. An image exists after its first build, also after a failed one, and is then updated. */
async function startVersion(aws: AwsClient, target: ImageTarget, build: StoredBuild): Promise<string> {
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
    const { imageVersion } = build.createsImage
      ? await aws.lambda("CreateMicrovmImage", "POST", ["microvm-images"], StartedVersionSchema, { body: { ...settings, name: imageNameOf(target.arn), tags: imageTags(target.installation, target.addressName) } })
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
  return (await listVersions(aws, target.arn)).find(({ codeArtifact }) => codeArtifact.uri === uri)?.imageVersion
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
