/** @jsxImportSource @opentui/solid */

import { Key } from "@solid-primitives/keyed"
import { createMemo, type Accessor, type JSX } from "solid-js"
import type { FrontendOutputBlock } from "../../../protocol/runtime/app-service-types.js"
import { BlockRenderer, type BlockRendererProps } from "./block-renderer.js"
import { joinsSubagentLines, terminalTranscript, visibleBlockIdentity, type PresentedTerminalRow } from "./visible-output-blocks.js"

type FullRowsProps = Omit<BlockRendererProps, "block" | "joined"> & {
  /** A resident viewport can measure each keyed row without owning presentation. */
  frameRow?: (block: Accessor<PresentedTerminalRow>, children: JSX.Element) => JSX.Element
}
/** Render raw transcript blocks through the terminal's fold and presentation. */
export function TranscriptRows(props: FullRowsProps & {
  blocks: readonly FrontendOutputBlock[]
  showThinking?: boolean
}) {
  const transcript = createMemo(() => terminalTranscript(props.blocks, props.showThinking))
  const render = (block: Accessor<PresentedTerminalRow>, joined: Accessor<boolean> = () => false) => {
    const row = <BlockRenderer {...props} block={block()} joined={joined()} />
    return props.frameRow?.(block, row) ?? row
  }
  return <>
    <Key each={transcript().timelineBlocks} by={visibleBlockIdentity}>{(block, index) => render(block, () => joinsSubagentLines(transcript().timelineBlocks[index() - 1], block()))}</Key>
    <Key each={transcript().pendingBlocks} by={visibleBlockIdentity}>{block => render(block)}</Key>
  </>
}
