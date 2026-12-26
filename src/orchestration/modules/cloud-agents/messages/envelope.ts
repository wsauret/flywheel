/** One message between the project's computer and a tool host: a JSON document and the bytes that it speaks of. File
 *  content and request bodies cross as those bytes, beside the document that a schema checks (ARCH-TOOLS-085). */

import type { Schema } from "effect"

/** The most bytes of one message, which leaves room for the largest file, image, or saved output beside its document. */
export const MAX_MESSAGE_BYTES = 128 * 1024 * 1024

/** What the other side sent is not a message of this protocol. */
export class MalformedMessage extends Error {}

const LENGTH_BYTES = 4
const NO_BYTES = new Uint8Array(0)
const utf8 = new TextDecoder("utf-8", { fatal: true })

/** Plain data, as JSON holds it. */
export type Json = typeof Schema.Json.Type

export interface Envelope {
  readonly document: Json
  readonly bytes: Uint8Array<ArrayBuffer>
}

/** @throws {Error} When the message is over the limit, which the other side would refuse. */
export function encodeEnvelope(document: { readonly kind: string }, bytes: Uint8Array = NO_BYTES): Uint8Array<ArrayBuffer> {
  const text = Buffer.from(JSON.stringify(document))
  const length = LENGTH_BYTES + text.byteLength + bytes.byteLength
  if (length > MAX_MESSAGE_BYTES) throw new Error(`This is over the limit of ${MAX_MESSAGE_BYTES} bytes for one message to or from a cloud machine.`)
  const message = new Uint8Array(length)
  new DataView(message.buffer).setUint32(0, text.byteLength)
  message.set(text, LENGTH_BYTES)
  message.set(bytes, LENGTH_BYTES + text.byteLength)
  return message
}

/** @throws {MalformedMessage} When the bytes hold no document. */
export function decodeEnvelope(message: Uint8Array<ArrayBuffer>): Envelope {
  if (message.byteLength < LENGTH_BYTES) throw new MalformedMessage("A message is shorter than its header.")
  const end = LENGTH_BYTES + new DataView(message.buffer, message.byteOffset).getUint32(0)
  if (end > message.byteLength) throw new MalformedMessage("A message is shorter than its document.")
  let document: Json
  try {
    document = JSON.parse(utf8.decode(message.subarray(LENGTH_BYTES, end)))
  } catch {
    throw new MalformedMessage("The document of a message is not JSON.")
  }
  return { document, bytes: message.slice(end) }
}
