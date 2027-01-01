import type { AgentEntry, AgentRowWords, BackgroundMark } from "../../protocol/client/work/background-index.js"
import type { BackgroundWorkRow } from "../../protocol/session/background-index-protocol-types.js"

/** One row of a tab. A heading takes no highlight. */
export type BackgroundListRow =
  | { readonly kind: "heading"; readonly id: string; readonly label: string; readonly count?: number }
  | { readonly kind: "action"; readonly id: string; readonly label: string; readonly detail?: string; readonly hint: string; readonly press: () => void }
  | { readonly kind: "agent"; readonly id: string; readonly entry: AgentEntry; readonly words: AgentRowWords }
  | { readonly kind: "more"; readonly id: string; readonly label: string }
  | { readonly kind: "command"; readonly id: string; readonly row: BackgroundWorkRow; readonly mark: BackgroundMark; readonly detail: string; readonly subagent: string | undefined }

/** One tab as the modal draws it. Each tab keeps its own highlight. */
export interface BackgroundTabView {
  readonly rows: readonly BackgroundListRow[]
  readonly cursor: number
  readonly revision: number
  /** How many agents or commands the tab holds. */
  readonly count: number
  /** What the tab says when it has no row. */
  readonly empty: string
}

/** A child-Cancel question that waits for the person's answer. */
export interface CancelQuestion {
  readonly kind: "workflow" | "subagent"
  readonly name: string
  readonly answer: (confirmed: boolean) => void
}
