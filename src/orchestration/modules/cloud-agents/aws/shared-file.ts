import { createHash, randomBytes } from "node:crypto"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { AwsClient } from "./aws-client.js"

const log = Log.create({ service: "cloud-agents" })

/** How long the address of a file works, which is enough for the machines of one large launch to start. */
const ADDRESS_SECONDS = 15 * 60

/** A file in the private store that a machine can get by its address, without a credential (ARCH-BOUNDARIES-020). */
export interface SharedFile extends AsyncDisposable {
  /** Anyone who has it can read the file until it expires, so it goes only to machines and in no record. */
  readonly address: string
  readonly sha256: string
}

/** Uploads a file to the account's private bucket and returns its download address and digest. Dispose of the result to
 *  delete the object. If the upload or signing fails, this requests deletion before it rethrows the error. */
export async function shareFile(aws: AwsClient, bucket: string, file: Blob): Promise<SharedFile> {
  // Nobody can guess it, because a setup script of another project can read every address that it knows.
  const key = randomBytes(32).toString("hex")
  const hash = createHash("sha256")
  for await (const chunk of file.stream()) hash.update(chunk)
  const remove = async (): Promise<void> => {
    try {
      await aws.s3("DeleteObject", "DELETE", [bucket, key])
    } catch (error) {
      log.warn("a file for cloud machines was not deleted, and the bucket deletes it after a day", { bytes: file.size, error: errorMessage(error) })
    }
  }
  try {
    await aws.upload(bucket, key, file)
    return { address: await aws.address(bucket, key, ADDRESS_SECONDS), sha256: hash.digest("hex"), [Symbol.asyncDispose]: remove }
  } catch (error) {
    await remove()
    throw error
  }
}