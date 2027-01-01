import { createMemo, mapArray, type Accessor } from "solid-js"

import type { ProtocolChatAttachment } from "../../../../../src/protocol/runtime/app-service-types.js"
import {
  ACCEPTED_IMAGE_TYPES, ATTACHMENT_LIMITS, attachmentKind, attachmentRefusalMessage, base64ByteLength, decodeUtf8Text,
  type AttachmentKind, type AttachmentRefusal,
} from "../../../../../src/protocol/client/chat/attachments.js"
import type { SessionDrafts } from "../../../client/session/workspace/session-drafts.js"

/** Base64 without a Buffer, which a browser does not have. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ""
  const step = 0x8000
  for (let offset = 0; offset < bytes.length; offset += step) binary += String.fromCharCode(...bytes.subarray(offset, offset + step))
  return btoa(binary)
}

/** An attachment waiting in the composer, with what its chip shows. */
interface ComposerAttachment extends ProtocolChatAttachment {
  readonly kind: AttachmentKind
  /** Encoded size, the cost the message carries. */
  readonly bytes: number
  /** A data URL for an image chip's thumbnail. */
  readonly preview?: string
}

type Prepared = { readonly attachment: ProtocolChatAttachment } | { readonly refusal: AttachmentRefusal }

/** A message as it leaves the composer: its words with one marker per
 *  attachment, and the attachments without their chip-only fields. */
export interface AttachedMessage {
  readonly text: string
  readonly attachments: readonly ProtocolChatAttachment[]
}

/** Re-encode steps when an image is over its limits, from the read tool's own
 *  cascade: fit the longest edge first, then trade quality, then size. */
const QUALITY_STEPS = [0.85, 0.7, 0.55, 0.4] as const
const SCALE_STEPS = [1, 0.75, 0.5, 0.35, 0.25] as const

const chipOf = (attachment: ProtocolChatAttachment): ComposerAttachment => {
  const kind = attachmentKind(attachment.mediaType, attachment.name ?? "")
  if (kind === undefined) throw new Error("Cannot show an unsupported prepared attachment")
  return { ...attachment, kind, bytes: base64ByteLength(attachment.data), ...(kind === "image" ? { preview: `data:${attachment.mediaType};base64,${attachment.data}` } : {}) }
}

/** The files a person attaches to the next message, from the chooser, a
 *  paste, or a drop. Each is read and bounded here, in the browser, so the
 *  message that leaves is already within what the runtime and the relay
 *  carry; a file that cannot be attached is reported in words and skipped.
 *  The draft of the shown session holds them. */
export function createComposerAttachments(drafts: SessionDrafts, sessionId: Accessor<string | undefined>) {
  // One chip per file, so a file that joins the draft keeps the chips before
  // it mounted, including a focused Remove button.
  const files = createMemo(() => drafts.read(sessionId()).attachments)
  const items = createMemo(mapArray(files, chipOf))
  return {
    items,
    preparing: () => drafts.preparing(sessionId()),
    /** `report` hears each refusal, which marks the draft that the files were for. */
    add(chosen: Iterable<File>, report: (message: string) => void): Promise<void> {
      return drafts.prepare(sessionId(), async (place) => {
        const refuse = (message: string): void => {
          drafts.refuseFile(place.sessionId)
          report(message)
        }
        try {
          for (const file of chosen) {
            const prepared = await prepareAttachment(file)
            if ("refusal" in prepared) {
              refuse(attachmentRefusalMessage(file.name || "The file", prepared.refusal))
              continue
            }
            const held = drafts.read(place.sessionId).attachments.reduce((sum, item) => sum + base64ByteLength(item.data), 0)
            if (held + base64ByteLength(prepared.attachment.data) > ATTACHMENT_LIMITS.messageMaxBytes) {
              refuse(attachmentRefusalMessage(file.name || "The file", { reason: "message-size", limitBytes: ATTACHMENT_LIMITS.messageMaxBytes }))
              continue
            }
            drafts.append(place.sessionId, { text: "", attachments: [prepared.attachment] }, "\n")
          }
        } catch { refuse("Flywheel could not read the file.") }
      })
    },
    remove(marker: string): void {
      drafts.edit(sessionId(), { attachments: files().filter((item) => item.marker !== marker) })
    },
    /** The text, then one marker per attachment on its own line. */
    toInput(text: string): AttachedMessage {
      const attachments = files()
      const markers = attachments.map((item) => item.marker).join(" ")
      return { text: attachments.length === 0 ? text : text.length === 0 ? markers : `${text}\n${markers}`, attachments }
    },
  }
}

/** Reads one file into an attachment within the limits, or says why not. */
async function prepareAttachment(file: File): Promise<Prepared> {
  const kind = attachmentKind(file.type, file.name)
  if (kind === undefined) return { refusal: { reason: "kind", mediaType: file.type } }
  return kind === "image" ? await prepareImage(file) : await prepareText(file)
}

/** The draft that the file joins numbers its marker. */
const prepared = (file: File, mediaType: string, bytes: Uint8Array): Prepared =>
  ({ attachment: { marker: "", mediaType, data: bytesToBase64(bytes), ...(file.name ? { name: file.name } : {}) } })

async function prepareText(file: File): Promise<Prepared> {
  if (file.size > ATTACHMENT_LIMITS.textMaxBytes) return { refusal: { reason: "size", limitBytes: ATTACHMENT_LIMITS.textMaxBytes } }
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (decodeUtf8Text(bytes) === undefined) return { refusal: { reason: "unreadable" } }
  return prepared(file, file.type.split(";", 1)[0] || "text/plain", bytes)
}

async function prepareImage(file: File): Promise<Prepared> {
  const encoded = await boundedImage(file)
  if (encoded === undefined) return { refusal: { reason: "unreadable" } }
  return prepared(file, encoded.type, new Uint8Array(await encoded.arrayBuffer()))
}

/** The image as the providers take it: an accepted type, within the edge and
 *  byte limits. A file already inside them is sent as it is, so a screenshot
 *  keeps its exact pixels; one outside them is redrawn through a canvas. A
 *  type the browser cannot decode yields nothing. */
async function boundedImage(file: File): Promise<Blob | undefined> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    return undefined
  }
  try {
    const longest = Math.max(bitmap.width, bitmap.height)
    const accepted = ACCEPTED_IMAGE_TYPES.includes(file.type)
    if (accepted && longest <= ATTACHMENT_LIMITS.imageMaxEdge && file.size <= ATTACHMENT_LIMITS.imageMaxBytes) return file
    // GIF animation does not survive a canvas; anything redrawn becomes PNG
    // when it was lossless and JPEG otherwise, so text in a screenshot stays
    // sharp and a photo stays small.
    const lossless = file.type === "image/png" || file.type === "image/gif"
    const fit = Math.min(1, ATTACHMENT_LIMITS.imageMaxEdge / longest)
    for (const scale of SCALE_STEPS) {
      const width = Math.max(1, Math.round(bitmap.width * fit * scale))
      const height = Math.max(1, Math.round(bitmap.height * fit * scale))
      if (lossless) {
        const png = await draw(bitmap, width, height, "image/png")
        if (png !== undefined && png.size <= ATTACHMENT_LIMITS.imageMaxBytes) return png
      }
      for (const quality of QUALITY_STEPS) {
        const jpeg = await draw(bitmap, width, height, "image/jpeg", quality)
        if (jpeg !== undefined && jpeg.size <= ATTACHMENT_LIMITS.imageMaxBytes) return jpeg
      }
    }
    return undefined
  } finally {
    bitmap.close()
  }
}

function draw(bitmap: ImageBitmap, width: number, height: number, type: string, quality?: number): Promise<Blob | undefined> {
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext("2d")
  if (!context) return Promise.resolve(undefined)
  context.drawImage(bitmap, 0, 0, width, height)
  return new Promise((resolve) => { canvas.toBlob((blob) => resolve(blob ?? undefined), type, quality) })
}

/** The files a paste or a drop carries, or none. */
export function transferredFiles(transfer: DataTransfer | null): File[] {
  if (!transfer) return []
  if (transfer.files.length > 0) return Array.from(transfer.files)
  const files: File[] = []
  for (const item of Array.from(transfer.items)) {
    if (item.kind !== "file") continue
    const file = item.getAsFile()
    if (file) files.push(file)
  }
  return files
}
