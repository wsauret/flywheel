import { Key } from "@solid-primitives/keyed"
import { createMemo } from "solid-js"
import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"
import { foldCallRows, type RunRow } from "../../../../../src/protocol/client/chat/transcript/tool-run-category.js"
import { foldTranscript } from "../../../../../src/protocol/client/chat/transcript/transcript-model.js"
import { rowIdentity, stretchCalls } from "../../../client/session/residents/tool-runs.js"
import { CompactToolRow } from "./compact-tool-row.js"

/** A card's operations without process controls. Standalone changes keep
 *  their place and separate the read runs on either side. */
export function CompactToolRows(props: {
  blocks: readonly FrontendOutputBlock[]
  onOpenFile?: (path: string, executionCwd: string | undefined) => void
  endOf?: (id: string) => number | undefined
}) {
  const rows = createMemo(() => foldTranscript(props.blocks, false).rows.flatMap((row): readonly RunRow[] => {
    // A row here opens nothing, so only reads share one: a line of other calls would hide what they did.
    if (row.kind === "toolStretch") return foldCallRows(stretchCalls(row)).flatMap((call): readonly RunRow[] => call.kind === "callLine" && !call.reads ? call.members : [call])
    return row.kind === "tool" ? [row] : []
  }))
  return <Key each={rows()} by={rowIdentity}>{row => <CompactToolRow row={row()} onOpenFile={props.onOpenFile} endOf={props.endOf} />}</Key>
}
