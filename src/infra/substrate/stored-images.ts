import { Result, Schema } from "effect"
import { SessionContentReferenceSchema, StoredMessageReferenceSchema, ToolStateReferenceSchema } from "./session-content-schema.js"
import { planSessionContent, stageSessionContentBatches, type SessionContentNodeRow, type SessionContentReference } from "./session-content.js"
import type { ChatAttachment } from "./events/chat-input.js"
import { isRecord } from "../guards/record.js"
import { resolveSessionContentReference, type ContentResolver, type ToolContentFactIdentity } from "./runtime-facts/tool-content.js"

/** The stored form of an image content part: its base64 bytes live once per
 *  session in the session content tree, and the fact or cell holds this
 *  bounded reference. Every reader hydrates it back to an inline image part
 *  at its read seam, so nothing past that seam sees this shape. */
export const StoredImagePartSchema = Schema.Struct({
  type: Schema.Literal("image_reference"),
  mediaType: Schema.String,
  content: SessionContentReferenceSchema,
  /** The source that the producing tool recorded on the inline part. Absent
   *  when it recorded none, and in every part stored before 2026-12-18, which
   *  reads back as an inline part without a source. */
  source: Schema.optionalKey(Schema.String),
})
export type StoredImagePart = typeof StoredImagePartSchema.Type

/** The stored form of a chat attachment: a `ChatAttachment` whose base64
 *  `data` lives in the session content tree, as `StoredImagePart` does. */
export const StoredAttachmentSchema = Schema.Struct({
  marker: Schema.String,
  mediaType: Schema.String,
  name: Schema.optionalKey(Schema.String),
  content: SessionContentReferenceSchema,
})
export type StoredAttachment = typeof StoredAttachmentSchema.Type

interface InlineImagePart {
  readonly type: "image"
  readonly mediaType: string
  readonly data: string
  readonly source?: string
}

interface PlannedContent<T> {
  readonly stored: T
  readonly nodes: readonly SessionContentNodeRow[]
}

/** The stored part of an inline image and the content nodes it needs. The
 *  caller commits the nodes with, or before, the fact or cell that holds the
 *  part. */
export function planStoredImage({ mediaType, data, source }: InlineImagePart): PlannedContent<StoredImagePart> {
  const { reference, nodes } = planSessionContent(data)
  return { stored: { type: "image_reference", mediaType, content: reference, ...(source === undefined ? {} : { source }) }, nodes }
}

/** The inline image of a stored part whose bytes are `data`. */
function inlineImage({ mediaType, source }: StoredImagePart, data: string): InlineImagePart {
  return { type: "image", mediaType, data, ...(source === undefined ? {} : { source }) }
}

/** The stored attachment of an inline one and the content nodes it needs. */
export function planStoredAttachment(attachment: ChatAttachment): PlannedContent<StoredAttachment> {
  const { reference, nodes } = planSessionContent(attachment.data)
  const { data: _data, ...fields } = attachment
  return { stored: { ...fields, content: reference }, nodes }
}

/** Every image of `parts` as a stored part, with the nodes of each image
 *  added to `nodes`. This is the one write-side conversion of content
 *  parts: a fact, a cell, or a command stores its images through it. */
export function planStoredImages<P extends { readonly type: string }>(parts: readonly P[], nodes: SessionContentNodeRow[]): Array<Exclude<P, InlineImagePart> | StoredImagePart> {
  const stored: Array<Exclude<P, InlineImagePart> | StoredImagePart> = []
  for (const part of parts) {
    // Each part passes exactly one of the two guards; two guards narrow both ways.
    if (isOther<P, InlineImagePart>(part, "image")) stored.push(part)
    else if (isKind<P, InlineImagePart>(part, "image")) {
      const planned = planStoredImage(part)
      nodes.push(...planned.nodes)
      stored.push(planned.stored)
    }
  }
  return stored
}

/** True for a part whose type is not `type`, which `Part` names. */
function isOther<P extends { readonly type: string }, Part extends { readonly type: string }>(part: P, type: Part["type"]): part is Exclude<P, Part> {
  return part.type !== type
}

/** True for a part whose type is `type`, which `Part` names. */
function isKind<P extends { readonly type: string }, Part extends { readonly type: string }>(part: P, type: Part["type"]): part is Extract<P, Part> {
  return part.type === type
}

/** The inline image of a stored part, with its bytes proven.
 *  @throws {InvariantViolation} When the content tree is missing or does not match. */
export function hydrateStoredImage(resolver: ContentResolver, sessionId: string, stored: StoredImagePart, at: ToolContentFactIdentity): InlineImagePart {
  return inlineImage(stored, resolveSessionContentReference(resolver, sessionId, stored.content, at))
}

/** The inline attachment of a stored one, with its bytes proven.
 *  @throws {InvariantViolation} When the content tree is missing or does not match. */
export function hydrateStoredAttachment(resolver: ContentResolver, sessionId: string, stored: StoredAttachment, at: ToolContentFactIdentity): ChatAttachment {
  const { content, ...fields } = stored
  return { ...fields, data: resolveSessionContentReference(resolver, sessionId, content, at) }
}

/** An asynchronous reader of proven session content, such as the store's
 *  read surface or the project-state client. */
export interface SessionContentTextReader {
  readonly readSessionContentText?: (sessionId: string, reference: SessionContentReference) => Promise<string | null>
}

/** The proven text of `reference` in `sessionId`, for the async readers of
 *  cells and commands, which hold no fact identity.
 *  @throws {Error} When the tree is missing, or the reader cannot read content. */
export async function readStoredContent(reader: SessionContentTextReader, sessionId: string, reference: SessionContentReference): Promise<string> {
  const text = await reader.readSessionContentText?.(sessionId, reference)
  if (typeof text !== "string") throw new TypeError(`Session ${sessionId} holds no stored content ${reference.root}`)
  return text
}

/** `parts` with each stored image read back to its inline bytes.
 *  @throws {Error} When a tree is missing or does not match its reference. */
export async function readStoredImages<P extends { readonly type: string }>(reader: SessionContentTextReader, sessionId: string, parts: readonly P[]): Promise<Array<Exclude<P, StoredImagePart> | InlineImagePart>> {
  const read: Array<Exclude<P, StoredImagePart> | Promise<InlineImagePart>> = []
  for (const part of parts) {
    if (isOther<P, StoredImagePart>(part, "image_reference")) read.push(part)
    else if (isKind<P, StoredImagePart>(part, "image_reference")) {
      read.push(readStoredContent(reader, sessionId, part.content).then((data) => inlineImage(part, data)))
    }
  }
  return Promise.all(read)
}

/** The inline attachment of a stored one, read back to its bytes.
 *  @throws {Error} When the tree is missing or does not match its reference. */
export async function readStoredAttachment(reader: SessionContentTextReader, sessionId: string, stored: StoredAttachment): Promise<ChatAttachment> {
  const { content, ...fields } = stored
  return { ...fields, data: await readStoredContent(reader, sessionId, content) }
}

/** Stages the bytes of `attachments` in the content tree of `sessionId` and
 *  answers their stored forms, for a writer that records them in a cell or a
 *  fact that it builds apart from its append. The cell or fact proves the
 *  references when it lands. */
export async function stageStoredAttachments(
  writer: { stageSessionContentNodes(sessionId: string, nodes: readonly SessionContentNodeRow[]): Promise<void> },
  sessionId: string,
  attachments: readonly ChatAttachment[],
): Promise<StoredAttachment[]> {
  const stored: StoredAttachment[] = []
  for (const attachment of attachments) {
    const planned = planStoredAttachment(attachment)
    await stageSessionContentBatches(planned.nodes, (nodes) => writer.stageSessionContentNodes(sessionId, nodes))
    stored.push(planned.stored)
  }
  return stored
}

const decodeStoredImage = Schema.decodeUnknownResult(StoredImagePartSchema, { onExcessProperty: "error" })
const decodeStoredMessage = Schema.decodeUnknownResult(StoredMessageReferenceSchema, { onExcessProperty: "error" })
const decodeToolState = Schema.decodeUnknownResult(ToolStateReferenceSchema, { onExcessProperty: "error" })
const decodeStoredAttachment = Schema.decodeUnknownResult(StoredAttachmentSchema, { onExcessProperty: "error" })

/** True for a value of the stored attachment shape, the one predicate that
 *  tells a stored attachment from an inline one. */
export const isStoredAttachment = (value: unknown): value is StoredAttachment => Result.isSuccess(decodeStoredAttachment(value))

/** Every session content reference that `payload` holds at a stored
 *  position: a stored image, message, tool state, or attachment. This is the
 *  one finder of such references: the writer proves them, and a remote
 *  reader fetches their trees. A model's `tool_use` input is never a stored
 *  position, so a value there of the reference shape is never found. */
export function sessionContentReferencesIn(payload: unknown): SessionContentReference[] {
  const found: SessionContentReference[] = []
  // Tool state occurs only on a finalized result cell or a change in its
  // conversation fact. Never treat arbitrary nested input or details as state.
  if (isRecord(payload) && typeof payload.conversationId === "string") {
    const results = Array.isArray(payload.changes) ? payload.changes : [payload]
    for (const result of results) {
      if (!isRecord(result) || typeof result.toolUseId !== "string" || !result.toolState) continue
      const state = decodeToolState(result.toolState)
      if (Result.isSuccess(state)) found.push(state.success.content)
    }
  }
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item)
      return
    }
    if (!isRecord(value) || value.type === "tool_use") return
    if (value.type === "image_reference") {
      const image = decodeStoredImage(value)
      if (Result.isSuccess(image)) {
        found.push(image.success.content)
        return
      }
    }
    if (value.type === "message_reference") {
      const message = decodeStoredMessage(value)
      if (Result.isSuccess(message)) {
        found.push(message.success.content)
        return
      }
    }
    const attachment = decodeStoredAttachment(value)
    if (Result.isSuccess(attachment)) {
      found.push(attachment.success.content)
      return
    }
    for (const child of Object.values(value)) walk(child)
  }
  walk(payload)
  return found
}
