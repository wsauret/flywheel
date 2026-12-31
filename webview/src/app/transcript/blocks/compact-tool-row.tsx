import { createMemo, Show, useContext } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import type { FrontendToolEntry } from "../../../../../src/protocol/runtime/app-service-types.js"
import { fileChangeHeading, type FileChangeBody, rowHeadline, rowPresentation, selectFileChangeBody } from "../../../../../src/protocol/client/chat/transcript/file-change-body.js"
import { mergeableRead, readRowLabel, readRowPath, readSummaryLabel, type RunRow } from "../../../../../src/protocol/client/chat/transcript/tool-run-category.js"
import { RowTime, TranscriptClock } from "../reading/row-time.js"
import { COMMAND_END_LABELS } from "../../../../../src/protocol/client/work/background-index.js"
import { blockIdentity } from "../../../../../src/protocol/transcript/block-identity.js"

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

/** One operation with no body to open on an agent card.
 *  It takes the disclosure row's layout without the hover
 *  surface, names the tool and what it acted on, and pulses its marker while
 *  the call runs. A merged read run is one of these rows naming every file.
 *  With `onOpenFile`, each file a read names is a link that opens it. */
export function CompactToolRow(props: { row: RunRow; onOpenFile?: ((path: string, executionCwd: string | undefined) => void) | undefined; endOf?: (id: string) => number | undefined }) {
  const clock = useContext(TranscriptClock)
  const timestamp = createMemo(() => props.row.kind === "callLine" ? props.row.members[0]!.timestamp : props.row.timestamp)
  const identity = createMemo(() => blockIdentity(props.row.kind === "callLine" ? props.row.members.at(-1)! : props.row))
  const running = createMemo(() => props.row.status === "pending" || props.row.status === "streaming" || props.row.status === "active" || (clock?.running?.(identity()) ?? false))
  const end = createMemo(() => (props.endOf ?? clock?.end)?.(identity()))
  const exitCode = () => (props.row.kind === "tool" ? props.row.exitCode : undefined)
  const ended = () => props.row.kind === "tool" && props.row.endedAs ? COMMAND_END_LABELS[props.row.endedAs] : undefined
  const detail = createMemo(() => props.row.kind === "tool" ? toolRowDetail(props.row, running(), selectFileChangeBody(props.row, undefined))
    : props.row.presentation.detail)
  const entries = createMemo(() => props.row.kind === "callLine" ? props.row.members : [props.row])
  // The files a read row names, each with the path that opens it. A row that
  // is not a read of a file keeps its plain detail.
  const linkedFiles = createMemo(() => {
    if (props.onOpenFile === undefined || !detail()) return
    const files = entries().map(read => ({ id: blockIdentity(read), label: readSummaryLabel(read), path: readRowPath(read), executionCwd: read.executionCwd }))
    return files.some((file) => file.path !== undefined) ? files : undefined
  })
  const name = () => props.row.kind === "tool" ? rowPresentation(props.row, running()).name : props.row.presentation.name
  const label = () => [name(), detail(), exitCode() !== undefined && exitCode() !== 0 ? `exit ${exitCode()}` : undefined, ended()].filter(Boolean).join(" ")
  return (
    <div class="block tool chain compact" classList={{ [`status-${props.row.status}`]: true,
      "execute-summary": props.row.kind === "tool" && props.row.runCategoryOverride === "execute" && !mergeableRead(props.row) }}>
      <div class="disclosure static" tabIndex={linkedFiles() ? undefined : 0} aria-label={linkedFiles() ? undefined : label()}>
        <span class="chevron"><span class="marker-dot" classList={{ live: running() }} /></span>
        <span class="tool-title">{name()}</span>
        <Show when={detail()}>
          <span class="tool-detail" classList={{ "tool-detail-error": props.row.status === "error", "tool-summary": props.row.kind === "tool" && rowPresentation(props.row, running()).summary !== undefined }}>
            <Show when={linkedFiles()} fallback={detail()}>
              {(files) => <Key each={files()} by="id">{(file, index) => <>
                {index() > 0 ? ", " : ""}
                <Show when={file().path} fallback={file().label}>
                  {(path) => <button class="tool-file-link" title="Open this file in the editor" onClick={() => props.onOpenFile?.(path(), file().executionCwd)}>{file().label}</button>}
                </Show>
              </>}</Key>}
            </Show>
          </span>
        </Show>
        <Show when={exitCode() !== undefined && exitCode() !== 0}><span class="exit-code">exit {exitCode()}</span></Show>
        <Show when={ended()}><span>{ended()}</span></Show>
        <RowTime timestamp={timestamp()} running={running()} end={end()} inline />
      </div>
      <Key each={entries()} by={blockIdentity}>{entry => <ToolOutcome entry={entry()} named={props.row.kind === "callLine"} />}</Key>
    </div>
  )
}
