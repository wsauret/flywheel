import { type Accessor, createContext, useContext } from "solid-js"
import { useTerminalSize } from "../terminal-size.js"
import type { Renderable } from "@opentui/core"
import type { StretchNotice } from "../../../protocol/transcript/notice-rows.js"

/** A Find landing keeps its delivery while the window moves to the command. */
export const WatchFindContext = createContext<Accessor<StretchNotice | undefined>>()

/** Report the painted Watch header to its own transcript viewport. */
export const WatchVisibilityContext = createContext<(toolUseId: string, lineCount: number, header: Renderable) => void>()

const TranscriptViewportHeightContext = createContext<Accessor<number>>()

export const TranscriptViewportHeightProvider = TranscriptViewportHeightContext.Provider

/** The scroll viewport's rows, or terminal rows when rendered outside a transcript. */
export function useTranscriptViewportHeight(): Accessor<number> {
  const height = useContext(TranscriptViewportHeightContext)
  if (height) return height
  const terminal = useTerminalSize()
  return () => terminal().height
}
