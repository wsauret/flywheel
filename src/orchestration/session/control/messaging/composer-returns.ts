import { Schema } from "effect"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { ComposerReturnSchema, returnedInputNoticeId, type ClaimComposerReturnsResult, type ComposerReturn } from "../../../../protocol/transcript/composer-returns.js"
import { ChatInputObjectSchema } from "../../../../infra/substrate/events/chat-input-schema.js"
import { readStoredAttachment, stageStoredAttachments, StoredAttachmentSchema } from "../../../../infra/substrate/stored-images.js"
import { owningChat } from "../../metadata/session-metadata-projection.js"
import { tryOpenConversationTree } from "../../conversation/tree/conversation-tree-handle.js"
import { QUEUED_USER_INPUT_IN_FLIGHT_KIND, queuedInputPayload, type QueuedUserInputCell } from "../../conversation/queued-user-inputs.js"
import { liveSessionControl } from "../live-session-control.js"

const COMPOSER_RETURN_KIND = "chat.composer_return"
/** Version 1 holds attachment bytes inline. A current writer uses it only
 *  for input without attachments; an earlier build stored attachments in it.
 *  Compatibility: last written by v0.1.5. */
const InlineCellSchema = Schema.Struct({ version: Schema.Literal(1), conversationId: Schema.NonEmptyString, ...ComposerReturnSchema.fields })
/** Version 2 holds each attachment as a reference to its bytes in the
 *  parent's content tree, which the writer stages before the cell. */
const StoredCellSchema = Schema.Struct({
  ...InlineCellSchema.fields,
  version: Schema.Literal(2),
  input: Schema.Struct({ ...ChatInputObjectSchema.fields, attachments: Schema.optionalKey(Schema.Array(StoredAttachmentSchema)) }),
})
const decode = Schema.decodeUnknownSync(Schema.Union([InlineCellSchema, StoredCellSchema]))

const log = Log.create({ service: "composer-returns" })

/** The returned input of one cell, with its stored attachments read back.
 *  @throws {Error} When the cell does not decode or its content is missing. */
async function readCell(reader: AsyncEventStateReadSurface, sessionId: string, payload: unknown): Promise<ComposerReturn> {
  const cell = decode(payload)
  if (cell.version === 1) {
    const { version: _version, conversationId: _conversationId, ...item } = cell
    return item
  }
  const { version: _version, conversationId: _conversationId, input: { attachments, ...input }, ...item } = cell
  if (!attachments) return { ...item, input }
  return { ...item, input: { ...input, attachments: await Promise.all(attachments.map((attachment) => readStoredAttachment(reader, sessionId, attachment))) } }
}

/** Atomically preserves unread human words on the owning chat and retires their
 * source hold. Repeated settlement never recreates a claimed convenience copy. */
export async function returnUnreadHumanInput(store: {
  readonly reader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
}, source: { readonly sessionId: string; readonly name: string }, cells: readonly QueuedUserInputCell[]): Promise<void> {
  if (cells.length === 0) return
  const parent = await owningChat(store.reader, source.sessionId)
  if (!parent) throw new Error(`No owning chat for returned input from ${source.sessionId}`)
  const tree = await tryOpenConversationTree({ sessionId: parent.id, conversationId: parent.conversationId, store: store.reader, writer: store.writer })
  if (!tree) throw new Error(`Missing parent conversation ${parent.conversationId}`)
  try {
    for (const cell of cells) {
      const noticeId = returnedInputNoticeId(source.sessionId, cell.key)
      const { origin: _origin, producer: _producer, attachments, ...input } = queuedInputPayload(cell)
      const fields = { conversationId: parent.conversationId, noticeId, sourceSessionId: source.sessionId, sourceName: source.name }
      // The cell lands in the parent's session, so its attachments are staged there.
      const payload = attachments
        ? StoredCellSchema.make({ version: 2, ...fields, input: { ...input, attachments: await stageStoredAttachments(store.writer, parent.id, attachments) } })
        : InlineCellSchema.make({ version: 1, ...fields, input })
      const message = `Subagent "${source.name}" finished before reading your message:\n\n${cell.text}`
      const timestamp = new Date().toISOString()
      for (;;) {
        const appends = await tree.prepareDisplayNoticeAppend(noticeId, message, timestamp)
        if (appends.length === 0) break
        try {
          const result = await store.writer.appendBatchGuarded(appends.map((append) => ({
            ...append, inFlight: [
              { op: "swap", sessionId: source.sessionId, kind: QUEUED_USER_INPUT_IN_FLIGHT_KIND, key: cell.key, expectedRaw: cell.raw, payload: null },
              { op: "put", kind: COMPOSER_RETURN_KIND, key: noticeId, payload },
            ],
          })))
          if (result.kind === "conflict") continue
        } catch (cause) {
          if (await tree.getEntry(noticeId)) break
          throw cause
        }
        liveSessionControl(store.reader, parent.id)?.publishCommittedNotice?.({ id: noticeId, message, timestamp: Date.parse(timestamp) })
        log.info("unread input return published", { sourceSessionId: source.sessionId, parentSessionId: parent.id, noticeId })
        break
      }
    }
  } finally { tree.dispose() }
}

/** Claims only copies naming a submission sent by the caller, exactly once. The transcript notice is
 * immutable; a lost claim reply loses only the optional local draft copy. */
export async function claimComposerReturns(store: { readonly reader: AsyncEventStateReadSurface; readonly writer: AsyncEventWriter }, sessionId: string, submissionIds: readonly string[]): Promise<ClaimComposerReturnsResult> {
  const chat = await owningChat(store.reader, sessionId)
  if (!chat || chat.id !== sessionId) return { ok: false, error: "Composer returns require an existing parent chat." }
  const sent = new Set(submissionIds)
  for (;;) {
    const rows = await store.reader.readInFlight(sessionId, COMPOSER_RETURN_KIND)
    if (rows.length === 0) return { ok: true, kind: "empty" }
    const matches = []
    for (const row of rows) {
      try {
        const item = await readCell(store.reader, sessionId, row.payload)
        if (item.input.submissionIds?.some((id) => sent.has(id))) matches.push({ row, item })
      } catch {
        log.warn("unreadable composer return retained", { sessionId, key: row.key, kind: row.kind, version: row.payload.version })
        return { ok: false, error: "A saved composer return is unreadable. Its words remain in the parent transcript." }
      }
    }
    if (matches.length === 0) return { ok: true, kind: "no_match" }
    if (await store.writer.swapInFlightBatch(sessionId, matches.map(({ row }) => ({ op: "swap", kind: row.kind, key: row.key, expectedRaw: row.raw, payload: null })))) {
      return { ok: true, kind: "claimed", items: matches.map(({ item }) => item) }
    }
  }
}

