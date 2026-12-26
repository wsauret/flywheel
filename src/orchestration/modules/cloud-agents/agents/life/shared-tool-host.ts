/** The tool host of this build in the private store, for the machines whose image has another build (ARCH-TOOLS-093). A
 *  large launch after an update needs it for every machine at once, so they share one upload. */

import type { SharedFile } from "../../aws/shared-file.js"
import type { ToolHostBundle } from "../../connection/tool-host-bundle.js"
import type { ServingImage } from "./start-groups.js"

/** An address works for 15 minutes, and a machine that got it still has to download the file. */
const ADDRESS_USE_MS = 10 * 60_000

interface Upload {
  readonly file: Promise<SharedFile>
  readonly atMs: number
  users: number
}

/** Answers the address of the uploaded build for the store of an image. The last user that disposes of it deletes the
 *  file. A failed upload rejects for each user that waited for it, and the next one uploads again. */
export function createSharedToolHost({ bundle, share, now }: {
  readonly bundle: () => Promise<ToolHostBundle>
  readonly share: (image: ServingImage, file: Blob) => Promise<SharedFile>
  readonly now: () => number
}) {
  const uploads = new Map<string, Upload>()
  return async (image: ServingImage): Promise<Pick<SharedFile, "address"> & AsyncDisposable> => {
    const known = uploads.get(image.arn)
    const upload = known && now() - known.atMs < ADDRESS_USE_MS ? known
      : { file: bundle().then(async ({ path }) => await share(image, Bun.file(path))), atMs: now(), users: 0 }
    uploads.set(image.arn, upload)
    upload.users += 1
    const leave = async (): Promise<void> => {
      upload.users -= 1
      if (upload.users > 0) return
      if (uploads.get(image.arn) === upload) uploads.delete(image.arn)
      await (await upload.file.catch(() => undefined))?.[Symbol.asyncDispose]()
    }
    try {
      return { address: (await upload.file).address, [Symbol.asyncDispose]: leave }
    } catch (error) {
      await leave()
      throw error
    }
  }
}
