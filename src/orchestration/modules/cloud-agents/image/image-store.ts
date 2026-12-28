import { randomUUID } from "node:crypto"
import { Schema } from "effect"
import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"
import { lockedJsonStorePath, mutateLockedJsonStore, readLockedJsonStore, type LockedJsonStoreOptions } from "../../../../infra/providers/auth/store/locked-json-store.js"
import { isImageIn } from "../account/account-objects.js"
import type { CloudPlace } from "../aws/identity/identity-store.js"
import { ImageInputsSchema } from "./refresh-rule.js"

const BuildSchema = Schema.Struct({
  /** The unguessable key of the upload. It also identifies the build at AWS, whose answer to a repeated request does
   *  not name the version that the first one started. */
  upload: Schema.String,
  inputs: ImageInputsSchema,
  startedAt: Schema.Number,
  /** `uploading` until all files are in the bucket. A restart cannot continue an upload, but it follows a build. */
  phase: Schema.Literals(["uploading", "building"]),
  /** Whether the build makes the image itself. An image that was there and is gone is never made again under its name. */
  createsImage: Schema.Boolean,
  /** Absent until AWS answered the request for the build. */
  version: Schema.optionalKey(Schema.String),
  /** The name that an unattended setup gave to the build, which its result keeps (ARCH-RUNTIME-107). */
  attempt: Schema.optionalKey(Schema.String),
})

const ImageSchema = Schema.Struct({
  /** The project's `address.name`. */
  projectRoot: Schema.String,
  /** AWS lost the image, and the project has another one. Its log group is still there, which only a removal deletes. */
  gone: Schema.optionalKey(Schema.Literal(true)),
  /** The version that machines start from. A running or failed build leaves it as it is. */
  active: Schema.optionalKey(Schema.Struct({ version: Schema.String, inputs: ImageInputsSchema, builtAt: Schema.Number, attempt: BuildSchema.fields.attempt })),
  build: Schema.optionalKey(BuildSchema),
  /** The last build, when it failed. AWS ran it when `inputs` says what it was made from, and `log` is the end of its
   *  build log. Without `inputs` it did not start. `interrupted` is one that only an exit of Flywheel kept from AWS. */
  failure: Schema.optionalKey(Schema.Struct({
    at: Schema.Number, reason: Schema.String, inputs: Schema.optionalKey(ImageInputsSchema), log: Schema.optionalKey(Schema.String),
    attempt: BuildSchema.fields.attempt, interrupted: Schema.optionalKey(Schema.Literal(true)),
  })),
})
export type StoredImage = typeof ImageSchema.Type
export type StoredBuild = typeof BuildSchema.Type

const StoreSchema = Schema.Struct({
  version: Schema.Literal(1),
  /** Names this installation and lane in the images that it makes (ARCH-RUNTIME-102). */
  installation: Schema.String,
  /** Keyed by image ARN, which names the account and the region. Its name is random, so this is the only place that says
   *  which image a project has. */
  images: Schema.Record(Schema.String, ImageSchema),
})
const decodeStore = Schema.decodeUnknownSync(StoreSchema)

interface StoredImages { readonly installation: string; readonly images: Map<string, StoredImage> }

/** What one lane of an installation knows about its images (ARCH-RUNTIME-008). The account service writes it, and
 *  every process of the lane can read it. It holds no credential. */
export interface ImageStore {
  /** Undefined until the first plan of a setup. Throws for a file that this release cannot read. */
  installation(): string | undefined
  images(): ReadonlyMap<string, StoredImage>
  /** The one image that a project has in an account and region. */
  imageOf(addressName: string, place: CloudPlace): { readonly arn: string; readonly image: StoredImage } | undefined
  /** Makes the installation's identity when there is none yet. */
  identify(initial?: string): Promise<string>
  /** Replaces the record of one image. Undefined forgets it. */
  update(arn: string, change: (image: StoredImage | undefined) => StoredImage | undefined): Promise<void>
  /** Records that AWS lost the image `lost` and that `image` takes its place. It is one write, so the project has an image
   *  at every moment, also after a crash. */
  replace(lost: string, arn: string, image: StoredImage): Promise<void>
}

export function createImageStore(userDataRoot: string, lane: ServeLane): ImageStore {
  const options: LockedJsonStoreOptions<StoredImages> = {
    location: { baseDir: userDataRoot, relativePath: `cloud-agents/${lane}.json` },
    empty: () => ({ installation: randomUUID(), images: new Map() }),
    decode: (value) => {
      const { installation, images } = decodeStore(value)
      return { installation, images: new Map(Object.entries(images)) }
    },
    encode: ({ installation, images }) => ({ version: 1, installation, images: Object.fromEntries(images) }),
  }
  const read = (): StoredImages | undefined => {
    const state = readLockedJsonStore(options)
    if (state.tag === "malformed") throw new Error(`This release of Flywheel cannot read ${lockedJsonStorePath(options.location)}. The images that it names stay in your AWS account.`)
    return state.tag === "valid" ? state.value : undefined
  }
  const known = (): ReadonlyMap<string, StoredImage> => read()?.images ?? new Map()
  return {
    installation: () => read()?.installation,
    images: known,
    imageOf(addressName, place) {
      for (const [arn, image] of known()) if (image.projectRoot === addressName && image.gone !== true && isImageIn(arn, place)) return { arn, image }
      return undefined
    },
    async identify(initial) {
      let identity = ""
      await mutateLockedJsonStore(initial === undefined ? options : { ...options, empty: () => ({ installation: initial, images: new Map() }) }, ({ installation }) => { identity = installation })
      return identity
    },
    async update(arn, change) {
      await mutateLockedJsonStore(options, ({ images }) => {
        const next = change(images.get(arn))
        if (next === undefined) images.delete(arn)
        else images.set(arn, next)
      })
    },
    async replace(lost, arn, image) {
      await mutateLockedJsonStore(options, ({ images }) => {
        images.set(lost, { projectRoot: image.projectRoot, gone: true })
        images.set(arn, image)
      })
    },
  }
}
