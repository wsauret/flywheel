import { Show } from "solid-js"

import type { FrontendToolEntry } from "../../../../../src/protocol/runtime/app-service-types.js"
import { fileChangeHeading, type FileChangeBody, rowHeadline, rowPresentation } from "../../../../../src/protocol/client/chat/transcript/file-change-body.js"
import { mergeableRead, readRowLabel, readSummaryLabel } from "../../../../../src/protocol/client/chat/transcript/tool-run-category.js"

/** Use the shared file and read headings. Watches keep their command summary. */
export function toolRowDetail(tool: FrontendToolEntry, active: boolean, body: FileChangeBody): string {
  if (mergeableRead(tool)) return readSummaryLabel(tool)
  const presentation = tool.watchCommand ? tool.presentation : rowPresentation(tool, active)
  const detail = (!tool.watchCommand ? fileChangeHeading(tool, body) : undefined) ?? rowHeadline(presentation)
  return tool.runCategoryOverride === "execute" ? detail.replace(/\s+/g, " ") : detail
}

/** A collapsed run still reports the outcome of each affected call. */
export function ToolOutcome(props: { entry: FrontendToolEntry; named: boolean }) {
  const message = () => props.entry.status === "error" ? props.entry.errorMessage
    : props.entry.status === "blocked" ? props.entry.statusMessage
    : props.entry.status === "interrupted" ? "Interrupted" : undefined
  return <Show when={message()}>{text =>
    <div class={props.entry.status === "error" ? "tool-error" : "tool-notice"}>{props.named ? `${readRowLabel(props.entry)}: ` : ""}{text()}</div>
  }</Show>
}
