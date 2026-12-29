import { type Accessor, createSignal } from "solid-js"

import type { FileDiffFile } from "../../../../../src/protocol/client/chat/transcript/file-change-body.js"
import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"
import { blockIdentity } from "../../../../../src/protocol/transcript/block-identity.js"
import { toolGroupKeys, type TranscriptViewRow } from "../../../client/session/residents/tool-runs.js"

interface BlockDisclosureState {
  readonly open: boolean
  /** A person set `open`. Without a choice a row shows how it arrived. */
  readonly chosen: boolean
}

interface BlockChoices {
  readonly open: readonly string[]
  readonly closed: readonly string[]
}

/** A reader's choices survive a reload. Without a choice a finished turn
 *  starts open, a growing group shows all calls, a generated picture shows and any other
 *  tool starts closed. */
export interface BlockDisclosure {
  state(sessionId: string, blockId: string): Accessor<BlockDisclosureState>
  /** Pass undefined to restore the default and omit the key on reload. */
  setOpen(sessionId: string, blockId: string, open: boolean | undefined): void
  /** The first of `keys` that holds a person's choice in a session. It reads
   *  only keys a choice or a render already named, so it creates nothing. */
  chosenKey(sessionId: string, keys: Iterable<string>): string | undefined
  fileExpanded(sessionId: string, blockId: string, file: Pick<FileDiffFile, "id" | "path">, singleFile?: boolean): boolean
  setFileExpanded(sessionId: string, blockId: string, file: Pick<FileDiffFile, "id" | "path">, expanded: boolean, singleFile?: boolean): void
  /** Every row and file key the reader chose open or closed in a session. */
  choices(sessionId: string): BlockChoices
  /** Takes the saved choices of a session that opens. It reports none of them. */
  adopt(sessionId: string, choices: { readonly open: readonly string[]; readonly closed?: readonly string[] | undefined }): void
}

const initialState: BlockDisclosureState = { open: false, chosen: false }

/** The key that opens the line a call shares, whichever line that is. */
export function callLineKey(blockId: string): string {
  return `${blockId}#line`
}

export type PersonMessage = Extract<FrontendOutputBlock, { kind: "userMessage" }>

/** The key that shows all of a person's message. It names the message as sent,
 *  because the message changes its block when the runtime shows it and again
 *  when the agent takes it up. */
export function personTextKey(disclosure: BlockDisclosure, sessionId: string, block: PersonMessage): string {
  const own = `${blockIdentity(block)}:text`
  const sent = block.submissionIds?.[0]
  if (sent === undefined) return own
  // A saved reading place can name the block. Compatibility: last written by v0.1.7.
  return disclosure.chosenKey(sessionId, [own]) ?? `submission:${sent}:text`
}

/** Reveal a landing one enclosing row at a time. Watch output has its own
 *  key even when the command currently occupies a group by itself. */
export function revealBlock(disclosure: BlockDisclosure, session: string, row: TranscriptViewRow, blockId: string): void {
  const open = (id: string) => {
    if (!disclosure.state(session, id)().open) disclosure.setOpen(session, id, true)
  }
  if (row.kind === "turnFold") return open(row.id)
  if (row.kind === "toolGroup") open(disclosure.chosenKey(session, toolGroupKeys(row)) ?? row.id)
  const block = row.kind === "toolGroup" ? row.members.find(member => blockIdentity(member) === blockId) : row
  if (row.kind === "toolGroup" && block?.kind === "tool") open(callLineKey(blockId))
  if (block?.kind === "tool" && block.watchCommand) open(blockId)
  if (block?.kind === "system" && block.watch) open(`watch:${block.id}`)
}

/** Owns row disclosure and file choice for the lifetime of one transcript.
 *  `onChoice` hears the session of each choice, after the choice holds. */
export function createBlockDisclosure(onChoice: (sessionId: string) => void = () => {}): BlockDisclosure {
  const states = new Map<string, ReturnType<typeof createSignal<BlockDisclosureState>>>()
  const fileKeys = new Map<string, string>()
  const keyOf = (sessionId: string, blockId: string) => `${sessionId}\u0000${blockId}`
  const fileKey = (sessionId: string, blockId: string, file: Pick<FileDiffFile, "id" | "path">, singleFile = false) => {
    const provisional = `${blockId}#diff:id:${singleFile ? "file-0" : file.id}`
    const path = file.path === undefined || file.path === "" ? undefined : `${blockId}#diff:path:${file.path}`
    const key = (path === undefined ? undefined : fileKeys.get(keyOf(sessionId, path)))
      ?? fileKeys.get(keyOf(sessionId, provisional)) ?? path ?? provisional
    fileKeys.set(keyOf(sessionId, provisional), key)
    if (path !== undefined) fileKeys.set(keyOf(sessionId, path), key)
    return key
  }
  const entry = (sessionId: string, blockId: string) => {
    const key = keyOf(sessionId, blockId)
    const current = states.get(key)
    if (current !== undefined) return current
    const created = createSignal(initialState)
    states.set(key, created)
    return created
  }

  const choose = (sessionId: string, blockId: string, open: boolean | undefined) => {
    entry(sessionId, blockId)[1](state => {
      if (open === undefined) return initialState
      return state.chosen && state.open === open ? state : { open, chosen: true }
    })
  }

  return {
    fileExpanded: (sessionId, blockId, file, singleFile) => entry(sessionId, fileKey(sessionId, blockId, file, singleFile))[0]().open,
    setFileExpanded: (sessionId, blockId, file, expanded, singleFile) => {
      choose(sessionId, fileKey(sessionId, blockId, file, singleFile), expanded)
      onChoice(sessionId)
    },
    state: (sessionId, blockId) => entry(sessionId, blockId)[0],
    setOpen: (sessionId, blockId, open) => {
      choose(sessionId, blockId, open)
      onChoice(sessionId)
    },
    adopt: (sessionId, { open, closed }) => {
      for (const key of open) choose(sessionId, key, true)
      for (const key of closed ?? []) choose(sessionId, key, false)
    },
    chosenKey: (sessionId, keys) => {
      for (const key of keys) {
        if (states.get(keyOf(sessionId, key))?.[0]().chosen === true) return key
      }
      return undefined
    },
    choices: (sessionId) => {
      const prefix = keyOf(sessionId, "")
      const chosen = [...states].flatMap(([key, [state]]) => key.startsWith(prefix) && state().chosen ? [{ key: key.slice(prefix.length), open: state().open }] : [])
      return { open: chosen.flatMap(choice => choice.open ? [choice.key] : []), closed: chosen.flatMap(choice => choice.open ? [] : [choice.key]) }
    },
  }
}
