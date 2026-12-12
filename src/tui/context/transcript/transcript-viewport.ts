import { type Accessor, createContext, useContext } from "solid-js"
import { useTerminalSize } from "../terminal-size.js"

const TranscriptViewportHeightContext = createContext<Accessor<number>>()

export const TranscriptViewportHeightProvider = TranscriptViewportHeightContext.Provider

/** The scroll viewport's rows, or terminal rows when rendered outside a transcript. */
export function useTranscriptViewportHeight(): Accessor<number> {
  const height = useContext(TranscriptViewportHeightContext)
  if (height) return height
  const terminal = useTerminalSize()
  return () => terminal().height
}
