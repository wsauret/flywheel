import { createContext, createSignal, useContext, type ParentProps } from "solid-js"
import type { TranscriptFindMatch } from "../../../../../src/protocol/transcript/transcript-protocol-types.js"

export interface Target {
  readonly sessionId: string
  /** A watch event lands on its command, not the hidden delivery row. */
  readonly blockId: string
  readonly context: NonNullable<TranscriptFindMatch["context"]>
}

const FindTarget = createContext<ReturnType<typeof createSignal<Target | undefined>>>()

/** The pane owns the selected source range; the bar and transcript are siblings. */
export function FindProvider(props: ParentProps) {
  const selection = createSignal<Target>()
  return <FindTarget.Provider value={selection}>{props.children}</FindTarget.Provider>
}

export function useFindTarget() {
  return useContext(FindTarget)
}
