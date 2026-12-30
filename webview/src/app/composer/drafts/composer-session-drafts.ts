import { createEffect, createMemo, createSignal, on, untrack } from "solid-js"
import type { ProtocolChatInputObject } from "../../../../../src/protocol/runtime/app-service-types.js"
import { createComposerDrafts } from "./composer-drafts.js"
import type { SessionDrafts } from "../../../client/session/residents/session-holds.js"

/** A child send in flight. Once `source` finished, `chat` takes what remains of its draft. */
interface ChildSend { readonly source: string | undefined; chat: string | undefined }

/** Owns session-addressed composer transfers and waits for a child send's receipt
 * before returning only its remaining local draft to the chat that the child's
 * view returns to. It never selects or focuses. */
export function createComposerSessionDrafts(options: {
  readonly sessionId: () => string | undefined
  /** The chat that the shown session's view is over, or undefined while it is unknown. */
  readonly chatSessionId: () => string | undefined
  readonly created: () => boolean
  /** Whether `sessionId`, the shown session or the one shown before it, takes no more input. */
  readonly finished: (sessionId: string | undefined) => boolean
  /** Whether `next` is a newer run of the agent of `left`, so the draft goes on with it. */
  readonly continues?: (left: string, next: string) => boolean
  readonly inactive: SessionDrafts["inactive"]
  readonly orphaned?: SessionDrafts["orphaned"]
  readonly read: () => ProtocolChatInputObject
  readonly write: (input: ProtocolChatInputObject) => void
  /** Makes `text` the box's draft and leaves its files as they are. */
  readonly commit: (text: string) => void
  readonly send: (input: ProtocolChatInputObject) => Promise<boolean>
  readonly report: () => void
}) {
  const sessionId = createMemo(options.sessionId)
  let current = untrack(sessionId)
  /** The chat that the view of `current` is over. */
  let over = untrack(options.chatSessionId)
  let sending: ChildSend | undefined
  const drafts = createComposerDrafts(options.inactive, current, options.orphaned)
  const empty = { text: "", attachments: [] }
  /** The drafts in which a file could not be added. A mark stays with its draft
   *  until the person edits that draft, so a switch away and back keeps it. */
  const [refused, setRefused] = createSignal<ReadonlySet<string | undefined>>(new Set())
  const markRefused = (id: string | undefined, refusedNow: boolean) => setRefused(marks => {
    if (marks.has(id) === refusedNow) return marks
    const next = new Set(marks)
    if (refusedNow) next.add(id)
    else next.delete(id)
    return next
  })
  const fileRefused = createMemo(() => refused().has(sessionId()))
  function appendInput(id: string, input: ProtocolChatInputObject): void {
    if (id !== current) { drafts.append(id, { text: input.text, attachments: input.attachments ?? [] }); return }
    const active = options.read()
    options.write({ text: active.text ? `${active.text}\n\n${input.text}` : input.text, attachments: [...active.attachments ?? [], ...input.attachments ?? []] })
  }
  /** Moves the draft of `source` to `target`, and answers whether there was one. */
  function hand(source: string, target: string): boolean {
    const input = options.read()
    const result = drafts.finish(source, target, { text: input.text, attachments: input.attachments ?? [] })
    if (result.moved) options.write(result.active)
    return result.moved
  }
  function transfer(source: string | undefined, chat: string | undefined): void {
    if (source && chat && hand(source, chat)) options.report()
  }
  /** Hands the draft of `source`, once it finished, to `chat`. While `chat` is unknown the draft waits. */
  function finish(source: string | undefined, chat: string | undefined): void {
    if (!options.finished(source)) return
    if (sending && sending.source === source) sending.chat ??= chat
    else transfer(source, chat)
  }
  createEffect(on([sessionId, options.chatSessionId, () => options.finished(sessionId())], ([next, chat]) => untrack(() => {
    if (next !== current) {
      const left = current
      current = next
      const active = options.read()
      const kept = drafts.move(next, { text: active.text, attachments: active.attachments ?? [] }, options.created())
      options.write(kept ?? empty)
      if (left !== undefined && next !== undefined && options.continues?.(left, next)) hand(left, next)
      // A view that follows its item can move on in the update that finishes
      // the session it leaves.
      finish(left, over)
    }
    over = chat
    finish(current, over)
  })))
  return {
    fileRefused,
    /** A file failure belongs to the draft it was added to, also when it arrives after a switch. */
    refuseFile: (source: string | undefined) => markRefused(source, true),
    /** The person changed the shown draft, which confirms it after a refused file. */
    edited: () => markRefused(current, false),
    capture: drafts.capture,
    adopt: drafts.adopt,
    appendInput,
    recall(source: string | undefined, input: ProtocolChatInputObject) {
      const active = options.read()
      const restored = drafts.recall(source, { text: input.text, attachments: input.attachments ?? [] }, { text: active.text, attachments: active.attachments ?? [] })
      if (restored) options.write(restored)
    },
    /** Puts refused words back into the empty draft that they left. */
    restore(source: string | undefined, text: string) {
      const active = options.read()
      const restored = drafts.restoreCommand(source, text, { text: active.text, attachments: active.attachments ?? [] })
      if (restored) options.write(restored)
      finish(current, over)
    },
    /** A command edit during launch is a new draft, not a suffix of the command. */
    acceptCommand(source: string, text: string) {
      const input = options.read()
      const active = { text: input.text, attachments: input.attachments ?? [] }
      const remaining = drafts.settle(source, text, active, "exact")
      if (remaining !== active) options.write(remaining)
    },
    /** Sends `shown`, the words the box shows, with the draft's files. An
     *  admitted send first commits `shown` as the draft, so a recalled
     *  message sends as the draft and its receipt settles against it. */
    submitChild(shown: string): void {
      if (sending || !shown.trim()) return
      options.commit(shown)
      const input = options.read()
      const receipt: ChildSend = { source: current, chat: undefined }
      sending = receipt
      void options.send({ ...input, text: input.text.trim() }).then((accepted) => {
        if (!accepted) return
        const active = options.read()
        options.write(drafts.settle(receipt.source, input.text, { text: active.text, attachments: active.attachments ?? [] }))
      }).finally(() => {
        sending = undefined
        transfer(receipt.source, receipt.chat)
        finish(current, over)
      })
    },
  }
}
