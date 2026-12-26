import { randomUUID } from "node:crypto"
import { Schema } from "effect"
import type { ServeLane } from "../../../../infra/platform/cli-subprocess.js"
import { lockedJsonStorePath, mutateLockedJsonStore, readLockedJsonStore, type LockedJsonStoreOptions } from "../../../../infra/providers/auth/store/locked-json-store.js"
import { ImageInputsSchema } from "./refresh-rule.js"

const BuildSchema = Schema.Struct({
  /** The unguessable key of the upload. It also identifies the build at AWS, whose answer to a repeated request does
   *  not name the version that the first one started. */
  upload: Schema.String,
  inputs: ImageInputsSchema,
  startedAt: Schema.Number,
  /** `uploading` until all files are in the bucket. A restart cannot continue an upload, but it follows a build. */
  phase: Schema.Literals(["uploading", "building"]),
  /** Absent until AWS answered the request for the build. */
  version: Schema.optionalKey(Schema.String),
})

const ImageSchema = Schema.Struct({
  projectRoot: Schema.String,
  /** The version that machines start from. A running or failed build leaves it as it is. */
  active: Schema.optionalKey(Schema.Struct({ version: Schema.String, inputs: ImageInputsSchema, builtAt: Schema.Number })),
  build: Schema.optionalKey(BuildSchema),
  /** The last build, when it failed. `log` is the end of its build log. */
  failure: Schema.optionalKey(Schema.Struct({ at: Schema.Number, reason: Schema.String, log: Schema.optionalKey(Schema.String) })),
})
export type StoredImage = typeof ImageSchema.Type
export type StoredBuild = typeof BuildSchema.Type

const StoreSchema = Schema.Struct({
  version: Schema.Literal(1),
  /** Names this installation and lane in the images that it makes (ARCH-RUNTIME-102). */
  installation: Schema.String,
  /** Keyed by image ARN, which names the account, the region, and the project's image. */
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
  /** Makes the installation's identity when there is none yet. */
  identify(): Promise<string>
  /** Replaces the record of one image. Undefined forgets it. */
  update(arn: string, change: (image: StoredImage | undefined) => StoredImage | undefined): Promise<void>
}

export function createImageStore(userDataRoot: string, lane: ServeLane): ImageStore {
  const options: LockedJsonStoreOptions<StoredImages> = {
    location: { baseDir: userDataRoot, relativePath: `cloud-machines/${lane}.json` },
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
  return {
    installation: () => read()?.installation,
    images: () => read()?.images ?? new Map(),
    async identify() {
      let identity = ""
      await mutateLockedJsonStore(options, ({ installation }) => { identity = installation })
      return identity
    },
    async update(arn, change) {
      await mutateLockedJsonStore(options, ({ images }) => {
        const next = change(images.get(arn))
        if (next === undefined) images.delete(arn)
        else images.set(arn, next)
      })
    },
  }
}
