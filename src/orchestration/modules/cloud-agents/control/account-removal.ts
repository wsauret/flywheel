import { Schema } from "effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { abortableSleep } from "../../../../infra/timing/abort.js"
import { BUILD_ROLE, bucketName, identityName, IMAGE_PREFIX, imageNameOf, INSTALLATION_TAG, isImageIn, isImageName, logGroupOf, OWN_TAG } from "../account/account-objects.js"
import { setUpRegions } from "../account/account-setup.js"
import { ForeignObject } from "../account/foreign-object.js"
import { deleteOwnRole, hasOwnTag } from "../account/iam-role.js"
import { listIdentities, removeIdentity } from "../account/identity-objects.js"
import { xmlValues, type AwsClient } from "../aws/aws-client.js"
import { unlessAbsent } from "../aws/aws-error.js"
import { AwsImageSchema, readImage, type AwsImage } from "../image/image-build.js"
import { hasEnded, listMachines, terminateMachine } from "../aws/machines.js"

const POLL_MS = 5_000
/** Longer than the minute that AWS takes to delete an image. */
const MAX_POLLS = 36

const ImagePageSchema = Schema.Struct({ items: Schema.Array(AwsImageSchema), nextToken: Schema.optionalKey(Schema.NullOr(Schema.String)) })
const LogGroupPageSchema = Schema.Struct({ logGroups: Schema.Array(Schema.Struct({ logGroupName: Schema.String })), nextToken: Schema.optionalKey(Schema.NullOr(Schema.String)) })
const NothingSchema = Schema.Struct({})

export interface RemovalReport {
  /** The ARNs of the images that are gone. */
  readonly images: readonly string[]
  /** The regions where nothing of the chosen installations is left, so that a project there needs a new setup. */
  readonly regions: readonly string[]
  /** Everything of Flywheel's that is still in the account, and why. A repeated removal tries it again. */
  readonly remaining: readonly { readonly object: string; readonly reason: string }[]
}

interface RemovalCounts {
  readonly images: number
  /** The machines that run or are suspended. */
  readonly machines: number
}

/** What a removal would take, read without a change. */
export interface RemovalInspection {
  /** The part of one installation and lane, and the part of all of them together. */
  readonly own: RemovalCounts
  readonly everyone: RemovalCounts
  /** How many other installations and lanes of Flywheel have something in the account. */
  readonly others: number
}

export async function inspectRemoval(options: Pick<Parameters<typeof removeAccountObjects>[0], "account" | "regions" | "client"> & { readonly installation: string }): Promise<RemovalInspection> {
  const { account, client, installation } = options
  const regions = [...new Set([...options.regions, ...await setUpRegions(client(options.regions[0]), account)])]
  const found = await Promise.all(regions.map(async (region) => {
    const aws = client(region)
    const [images, identities] = await Promise.all([listImages(aws), listIdentities(aws)])
    return {
      images: await Promise.all(images.filter(isOwn).map(async ({ imageArn, tags }) => ({
        by: tags?.[INSTALLATION_TAG], machines: (await listMachines(aws, imageArn)).filter((machine) => !hasEnded(machine)).length,
      }))),
      identities: identities.map((identity) => identity.installation),
    }
  }))
  const images = found.flatMap((region) => region.images)
  const count = (of: typeof images): RemovalCounts => ({ images: of.length, machines: of.reduce((sum, { machines }) => sum + machines, 0) })
  const installations = new Set([...images.map(({ by }) => by), ...found.flatMap(({ identities }) => identities)])
  installations.delete(installation)
  return { own: count(images.filter(({ by }) => by === installation)), everyone: count(images), others: installations.size }
}

/** Deletes what Flywheel made in one account, in every region where it was set up. `installation` limits it to the
 *  images and the cloud identities of one installation and lane. The bucket and the build role serve every
 *  installation, so they stay while another one needs them. */
export async function removeAccountObjects(options: {
  readonly account: string
  /** Where this computer set up cloud machines, and at least one region. AWS names the other ones. */
  readonly regions: readonly [string, ...string[]]
  readonly installation: string | undefined
  /** The ARNs of the images that this computer made. One that lost its tags at AWS stays and is named. AWS keeps the log
   *  group of one that is gone, and no list of images names it. */
  readonly known: readonly string[]
  readonly client: (region: string) => AwsClient
  readonly signal: AbortSignal
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}): Promise<RemovalReport> {
  const { account, installation, client, signal, sleep = abortableSleep } = options
  const images: string[] = []
  const regions: string[] = []
  const remaining: { object: string; reason: string }[] = []
  /** Answers whether the object is gone, and records why not. */
  const attempt = async (object: string, work: () => Promise<void>): Promise<boolean> => {
    try {
      await work()
      return true
    } catch (error) {
      signal.throwIfAborted()
      remaining.push({ object, reason: errorMessage(error) })
      return false
    }
  }
  const chosen = (by: string | undefined): boolean => installation === undefined || by === installation
  const keep = (object: string, reason: string): void => { remaining.push({ object, reason }) }

  /** Answers whether nothing of Flywheel is left in the region. */
  async function removeRegion(region: string): Promise<boolean> {
    const aws = client(region)
    const bucket = `bucket ${bucketName(account, region)}`
    let ownLeft = false
    let othersLeft = false
    const listed = await attempt(`what Flywheel made in ${region}`, async () => {
      // The log groups come first. AWS makes an image before its log group, so the later list has the image of each group
      // that is still in use, also when another installation builds now.
      const logged = installation === undefined ? await listLoggedImages(aws) : []
      const [found, identities] = await Promise.all([listImages(aws), listIdentities(aws)])
      for (const image of found) {
        if (!isOwn(image)) {
          if (!options.known.includes(image.imageArn)) continue
          keep(`image ${image.name}`, "It lost its tags at AWS, and Flywheel deletes no image without them.")
          ownLeft = true
        } else if (!chosen(image.tags?.[INSTALLATION_TAG])) othersLeft = true
        else if (await attempt(`image ${image.name}`, () => removeImage(aws, image, { signal, sleep }))) images.push(image.imageArn)
        else ownLeft = true
      }
      const gone = new Set([...options.known.filter((arn) => isImageIn(arn, { account, region })).map(imageNameOf), ...logged])
      for (const { name } of found) gone.delete(name)
      for (const name of gone) {
        const group = logGroupOf(name)
        if (!await attempt(`log group ${group}`, () => deleteLogGroup(aws, group))) ownLeft = true
      }
      // The role of an identity whose other objects are gone shows in no list.
      const own = installation === undefined ? [] : [{ name: identityName(installation, region), installation }]
      for (const { name } of [...identities.filter((identity) => chosen(identity.installation) && identity.name !== own[0]?.name), ...own]) {
        // An image that stays can still be used or built, which needs the identity.
        if (ownLeft) keep(`cloud identity ${name}`, "An image that stays uses it.")
        else if (!await attempt(`cloud identity ${name}`, () => removeIdentity(aws, name))) ownLeft = true
      }
      if (identities.some((identity) => !chosen(identity.installation))) othersLeft = true
    })
    if (!listed) return false
    if (!ownLeft) regions.push(region)
    if (ownLeft || othersLeft) {
      keep(bucket, othersLeft ? "Another installation of Flywheel uses it." : "Something that stays uses it.")
      return false
    }
    return attempt(bucket, () => removeBucket(aws, bucketName(account, region)))
  }

  const [anyRegion] = options.regions
  let known: readonly string[] = []
  // Without the list, another region can hold an image that needs the build role.
  const complete = await attempt("the regions of the account", async () => { known = await setUpRegions(client(anyRegion), account) })
  const emptied = await Promise.all([...new Set([...options.regions, ...known])].map((region) => removeRegion(region)))
  if (complete && emptied.every(Boolean)) await attempt(`role ${BUILD_ROLE}`, () => deleteOwnRole(client(anyRegion), BUILD_ROLE))
  else keep(`role ${BUILD_ROLE}`, "Something that stays uses it.")
  return { images, regions, remaining }
}

const isOwn = ({ tags }: AwsImage): boolean => tags?.[OWN_TAG.key] === OWN_TAG.value

/** The images in the client's region whose name starts like Flywheel's, each with its tags, which the list of AWS leaves out. */
async function listImages(aws: AwsClient): Promise<readonly AwsImage[]> {
  const names: { readonly imageArn: string; readonly name: string }[] = []
  for (let next: string | null | undefined; ;) {
    const page: typeof ImagePageSchema.Type = await aws.lambda("ListMicrovmImages", "GET", ["microvm-images"], ImagePageSchema, { query: { nameFilter: IMAGE_PREFIX, maxResults: "50", ...(next ? { nextToken: next } : {}) } })
    names.push(...page.items)
    if (!page.nextToken) break
    next = page.nextToken
  }
  // The filter also finds the text inside a name.
  const images = await Promise.all(names.filter(({ name }) => name.startsWith(IMAGE_PREFIX)).map(({ imageArn }) => readImage(aws, imageArn)))
  return images.filter((image) => image !== undefined)
}

/** The names of Flywheel's images in the client's region that have a log group, also those that are gone. */
async function listLoggedImages(aws: AwsClient): Promise<readonly string[]> {
  const names: string[] = []
  for (let next: string | null | undefined; ;) {
    const page: typeof LogGroupPageSchema.Type = await aws.logs("DescribeLogGroups", { logGroupNamePrefix: logGroupOf(IMAGE_PREFIX), ...(next ? { nextToken: next } : {}) }, LogGroupPageSchema)
    names.push(...page.logGroups.map(({ logGroupName }) => logGroupName.slice(logGroupOf("").length)).filter(isImageName))
    if (!page.nextToken) return names
    next = page.nextToken
  }
}

/** Ends the image's machines, then deletes its log group and the image. The image goes last, because it is what a
 *  repeated removal finds. */
async function removeImage(aws: AwsClient, image: AwsImage, wait: { readonly signal: AbortSignal; readonly sleep: (ms: number, signal: AbortSignal) => Promise<void> }): Promise<void> {
  if (image.state === "CREATING" || image.state === "UPDATING") throw new Error("It is being built. Remove it when the build has ended.")
  const until = async (done: () => Promise<boolean>, late: string): Promise<void> => {
    for (let polls = 0; !await done(); polls += 1) {
      if (polls >= MAX_POLLS) throw new Error(late)
      await wait.sleep(POLL_MS, wait.signal)
    }
  }
  const live = (await listMachines(aws, image.imageArn)).filter((machine) => !hasEnded(machine))
  await Promise.all(live.map(({ microvmId }) => terminateMachine(aws, microvmId)))
  // AWS refuses to delete an image while a machine of it is ending.
  await until(async () => (await listMachines(aws, image.imageArn)).every(({ state }) => state === "TERMINATED"), "Its machines did not end in time.")
  await deleteLogGroup(aws, logGroupOf(image.name))
  if (image.state !== "DELETING") await unlessAbsent(() => aws.lambda("DeleteMicrovmImage", "DELETE", ["microvm-images", image.imageArn], NothingSchema), "ResourceNotFoundException")
  await until(async () => {
    const now = await readImage(aws, image.imageArn)
    if (now?.state === "DELETE_FAILED") throw new Error("AWS could not delete it.")
    return now === undefined || now.state === "DELETED"
  }, "AWS did not finish its deletion in time.")
}

async function deleteLogGroup(aws: AwsClient, logGroupName: string): Promise<void> {
  await unlessAbsent(() => aws.logs("DeleteLogGroup", { logGroupName }, NothingSchema), "ResourceNotFoundException")
}

/** Deletes the bucket with its content. AWS deletes unfinished uploads together with the bucket. */
async function removeBucket(aws: AwsClient, bucket: string): Promise<void> {
  await unlessAbsent(async () => {
    const tagging = await unlessAbsent(() => aws.s3("GetBucketTagging", "GET", [bucket], { query: { tagging: "" } }), "NoSuchTagSet")
    if (!hasOwnTag(tagging ?? "")) throw new ForeignObject({ kind: "bucket", name: bucket }, "Flywheel did not make it.")
    // Each page is deleted before the next is read, so the first page is always the next one.
    for (;;) {
      const keys = xmlValues(await aws.s3("ListBucket", "GET", [bucket], { query: { "list-type": "2" } }), "Key")
      if (keys.length === 0) break
      for (const key of keys) await aws.s3("DeleteObject", "DELETE", [bucket, ...key.split("/")])
    }
    await aws.s3("DeleteBucket", "DELETE", [bucket])
  }, "NoSuchBucket")
}
