import { createMemo, type Accessor } from "solid-js"

import type { FrontendOutputBlock } from "../../../../src/protocol/runtime/app-service-types.js"
import { blockIdentity } from "../../../../src/protocol/transcript/block-identity.js"
import { rowIdentity, rowsThrough, type TranscriptViewRow } from "../../client/session/residents/tool-runs.js"
import type { TranscriptInsert, WebModuleClient } from "../../web-module-client.js"
import type { LocalMessage } from "./blocks/message/local-message.js"

/** What a module stands between the rows. */
interface InsertedRow {
  readonly kind: "inserted"
  readonly insert: TranscriptInsert
}

/** The key a row renders under. A message that this client sent keeps the row
 *  of its own copy when the runtime shows it, and when its agent takes it up. */
export function drawnKey(row: TranscriptViewRow | LocalMessage | InsertedRow): string {
  if (row.kind === "inserted") return `inserted:${row.insert.id}`
  if (row.kind === "local") return `submission:${row.id}`
  const sent = row.kind === "userMessage" ? row.submissionIds?.[0] : undefined
  return sent === undefined ? rowIdentity(row) : `submission:${sent}`
}

/** Places the row that a module offers for this session in the presented window. */
export function createTranscriptInsert(extensions: readonly WebModuleClient[], sessionId: Accessor<string>, blocks: Accessor<readonly FrontendOutputBlock[]>, atTail: Accessor<boolean>) {
  const insert = createMemo(() => {
    const offered = extensions.map(extension => extension.transcriptInsert?.()).find(candidate => candidate !== undefined)
    return offered?.sessionId === sessionId() ? offered : undefined
  })
  const place = createMemo(() => insert()?.place(blocks(), atTail()))
  return {
    /** The block that a tool group ends at, because the row stands below it. */
    breakAfter: createMemo(() => {
      const at = place()
      const block = at === undefined ? undefined : blocks()[at]
      return block && blockIdentity(block)
    }),
    /** `rows` with the row below the one that holds its block, or the nearest one before it. */
    into<Row extends TranscriptViewRow>(rows: readonly Row[]): readonly (Row | InsertedRow)[] {
      const shown = insert()
      const at = place()
      if (shown === undefined || at === undefined) return rows
      const above = rowsThrough(rows, blocks(), at)
      return [...rows.slice(0, above), { kind: "inserted", insert: shown }, ...rows.slice(above)]
    },
  }
}
