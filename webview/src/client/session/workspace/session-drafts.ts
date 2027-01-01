import { createSignal, untrack } from "solid-js"

import type { ProtocolChatAttachment, ProtocolChatInputObject } from "../../../../../src/protocol/runtime/app-service-types.js"
import { attachmentKind, attachmentMarker, nextAttachmentOrdinal } from "../../../../../src/protocol/client/chat/attachments.js"
import type { ComposerCheckpoint } from "../../input/input-reload-checkpoint.js"
import { createQuestionInteractions, type QuestionInteractions } from "./question-interactions.js"

/** The unsent words and files of one session. */
interface Draft {
  readonly text: string
  readonly attachments: readonly ProtocolChatAttachment[]
  /** A file could not be added, and the person has not changed the draft since. */
  readonly fileRefused?: true
}

/** A session, or undefined for the new chat that the runtime has not created. */
type DraftOwner = string | undefined

/** Where the files that a composer still reads belong. It follows their draft
 *  when that draft moves to another session. */
interface FilePlace { readonly sessionId: DraftOwner }

/** The one owner of what the person has not sent, for every session of the page
 *  and every composer on it. A composer keeps no copy: it shows and edits the
 *  draft of the session that its view shows, so words that move to a session
 *  appear in every composer that shows it, and stay when none does. */
export interface SessionDrafts {
  /** The draft of a session. Reactive, and the same object until that draft changes. */
  read(sessionId: DraftOwner): Draft
  /** Whether a session holds words, files, or a file that is still being read. Reactive. */
  holds(sessionId: DraftOwner): boolean
  /** Whether a file for this draft is still being read. Reactive. */
  preparing(sessionId: DraftOwner): boolean
  /** The person's own change, which also confirms the draft after a refused file. */
  edit(sessionId: DraftOwner, change: Partial<Pick<Draft, "text" | "attachments">>): void
  /** Adds a message after what the draft holds, with `gap` between their words.
   *  Its files get markers of their own in this draft. */
  append(sessionId: DraftOwner, message: ProtocolChatInputObject, gap: "\n" | "\n\n"): void
  /** Puts refused words back, unless the person has written something else there. */
  restore(sessionId: DraftOwner, text: string): void
  /** Removes accepted words, unless the person has edited the draft. */
  settle(sessionId: DraftOwner, accepted: string): void
  /** Sends the draft with `text` as its words and keeps it until the runtime
   *  accepts it. Then its words and files go, and what the person added after
   *  them stays. A session has one such send at a time; another one does
   *  nothing, so `dispatch` runs only for a send that starts, at once. */
  send(sessionId: DraftOwner, text: string, dispatch: () => Promise<boolean>): Promise<void>
  /** Moves the draft of `source`, which takes no more input, to `target`: after
   *  its draft and a blank line. A send of `source` on its way settles first,
   *  so only what remains moves. `moved` hears of a move that had something to take. */
  hand(source: string, target: string, moved?: () => void): void
  /** Remember drafts seen during an assignment across views. Hand only those
   *  drafts back once both completion and the destination are known. */
  observeAssignment(source: string, completed: boolean, chat: DraftOwner, moved: (source: string, chat: string) => void): void
  /** A view shows the new chat. An empty one takes the draft of a session that is gone. */
  openNewChat(): void
  /** A view follows the new chat to the session that the runtime created for it. */
  created(sessionId: string): void
  /** Reads files into a draft. `work` appends each file to its place. */
  prepare(sessionId: DraftOwner, work: (place: FilePlace) => Promise<void>): Promise<void>
  refuseFile(sessionId: DraftOwner): void
  /** Settles once no draft waits for a file. */
  settled(): Promise<void>
  /** The sessions that hold a draft, without the new chat. */
  sessions(): readonly string[]
  /** Drops the draft of a session that the person deleted or that is gone. */
  delete(sessionId: string): void
  /** The choices of the questions that wait. */
  readonly questions: QuestionInteractions
  /** Everything the next page needs, opened on `shown`. `first` are messages
   *  that go back to the new chat's draft, ahead of what it holds. */
  capture(shown: DraftOwner, first?: readonly ProtocolChatInputObject[]): ComposerCheckpoint
}

const EMPTY: Draft = { text: "", attachments: [] }
const filled = (draft: Draft): boolean => draft.text !== "" || draft.attachments.length > 0

/** `draft` with `message` after it. The message loses its generated marker line,
 *  and each of its files gets an ordinal after the files of the draft. */
function joined(draft: Draft, { text, attachments: files = [] }: ProtocolChatInputObject, gap: string): Draft {
  const attachments = [...draft.attachments]
  let ordinal = nextAttachmentOrdinal(attachments.map((file) => file.marker))
  for (const file of files) {
    const kind = attachmentKind(file.mediaType, file.name ?? "")
    if (kind !== undefined) attachments.push({ ...file, marker: attachmentMarker(kind, ordinal++, file.name) })
  }
  const markers = files.map((file) => file.marker).join(" ")
  const words = text === markers ? "" : markers && text.endsWith(`\n${markers}`) ? text.slice(0, -markers.length - 1) : text
  return { ...draft, text: [draft.text, words].filter(Boolean).join(gap), attachments }
}

export function createSessionDrafts(deps: {
  /** Whether the runtime no longer has `sessionId`, which had no title. Another
   *  client can remove an unused session that holds a draft here, and the next
   *  new session then takes that draft (PI-INTERACTION-012). */
  readonly orphaned: (sessionId: string) => boolean
  /** What the page before this one left. */
  readonly saved?: ComposerCheckpoint | undefined
}): SessionDrafts {
  const drafts = new Map<DraftOwner, Draft>()
  const awaitingCompletion = new Set(deps.saved?.awaitingCompletion)
  const files = new Map<{ sessionId: DraftOwner }, Promise<void>>()
  const sends = new Map<DraftOwner, { handed?: { readonly target: string; readonly moved: (() => void) | undefined } }>()
  const questions = createQuestionInteractions()
  const [changes, changed] = createSignal(undefined, { equals: false })

  const held = (id: DraftOwner): Draft => drafts.get(id) ?? EMPTY
  function put(id: DraftOwner, draft: Draft): void {
    if (filled(draft)) drafts.set(id, draft)
    else drafts.delete(id)
    changed(undefined)
  }
  /** Moves a whole draft, with the files that it still waits for. */
  function move(source: DraftOwner, target: DraftOwner): boolean {
    const waiting = [...files.keys()].filter((place) => place.sessionId === source)
    const draft = drafts.get(source)
    if (draft === undefined && waiting.length === 0) return false
    for (const place of waiting) place.sessionId = target
    drafts.delete(source)
    // A draft that meets no other keeps its markers.
    put(target, draft === undefined ? held(target) : drafts.has(target) ? joined(held(target), draft, "\n\n") : draft)
    return true
  }
  function hand(source: string, target: string, moved?: () => void): void {
    if (source === target) return
    const sending = sends.get(source)
    if (sending !== undefined) sending.handed ??= { target, moved }
    else if (move(source, target)) moved?.()
  }
  function openNewChat(): void {
    if (drafts.has(undefined)) return
    const orphan = sessions().find(deps.orphaned)
    if (orphan !== undefined) move(orphan, undefined)
  }
  const sessions = (): readonly string[] => [...drafts.keys()].filter((id) => id !== undefined)
  const preparing = (id: DraftOwner): boolean => {
    changes()
    return [...files.keys()].some((place) => place.sessionId === id)
  }

  if (deps.saved !== undefined) {
    const { sessionId, active, newChat, drafts: others, questions: choices } = deps.saved
    for (const [id, draft] of [...Object.entries(others), [undefined, newChat], [sessionId, active]] as const) if (draft !== undefined && filled(draft)) drafts.set(id, draft)
    questions.adopt(choices)
  }

  return {
    questions, preparing, hand, openNewChat, sessions,
    observeAssignment(source, completed, chat, moved) {
      if (!completed) {
        if (drafts.has(source) || preparing(source)) awaitingCompletion.add(source)
        else awaitingCompletion.delete(source)
      } else if (chat !== undefined && awaitingCompletion.delete(source)) hand(source, chat, () => moved(source, chat))
    },
    read(id) {
      changes()
      return held(id)
    },
    holds: (id) => preparing(id) || drafts.has(id),
    edit(id, change) {
      const { text, attachments } = held(id)
      put(id, { text, attachments, ...change })
    },
    append(id, message, gap) { put(id, joined(held(id), message, gap)) },
    restore(id, text) { if (!drafts.has(id)) put(id, { ...EMPTY, text }) },
    settle(id, accepted) { if (held(id).text === accepted) put(id, { ...held(id), text: "" }) },
    async send(id, text, dispatch) {
      if (sends.has(id)) return
      const sending: NonNullable<ReturnType<typeof sends.get>> = {}
      sends.set(id, sending)
      const { attachments: sent } = held(id)
      put(id, { ...held(id), text })
      try {
        if (await dispatch()) {
          const draft = held(id)
          put(id, {
            ...draft,
            text: draft.text.startsWith(text) ? draft.text.slice(text.length) : draft.text,
            attachments: draft.attachments.filter((file) => !sent.includes(file)),
          })
        }
      } finally {
        sends.delete(id)
        if (sending.handed !== undefined && id !== undefined) hand(id, sending.handed.target, sending.handed.moved)
      }
    },
    created(id) {
      openNewChat()
      move(undefined, id)
    },
    async prepare(id, work) {
      const place = { sessionId: id }
      const reading = work(place).finally(() => {
        files.delete(place)
        changed(undefined)
      })
      files.set(place, reading)
      changed(undefined)
      await reading
    },
    refuseFile(id) { if (drafts.has(id)) put(id, { ...held(id), fileRefused: true }) },
    async settled() { while (files.size > 0) await Promise.allSettled(files.values()) },
    delete(id) { awaitingCompletion.delete(id); put(id, EMPTY) },
    capture: (shown, first = []) => untrack(() => {
      const saved = ({ text, attachments }: Draft): ComposerCheckpoint["active"] => ({ text, attachments })
      const pending = [...awaitingCompletion].filter((id) => drafts.has(id))
      const newChat = first.length === 0 ? held(undefined) : [...first, held(undefined)].reduce((draft: Draft, message) => joined(draft, message, "\n"), EMPTY)
      return {
        ...(shown === undefined ? {} : { sessionId: shown }),
        active: saved(shown === undefined ? newChat : held(shown)),
        ...(shown === undefined || !filled(newChat) ? {} : { newChat: saved(newChat) }),
        drafts: Object.fromEntries(sessions().filter((id) => id !== shown).map((id) => [id, saved(held(id))])),
        ...(pending.length === 0 ? {} : { awaitingCompletion: pending }),
        questions: questions.capture(),
      }
    }),
  }
}
