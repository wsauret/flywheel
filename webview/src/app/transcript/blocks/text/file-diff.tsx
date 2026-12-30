import { createEffect, createMemo, createSignal, For, Index, on, onCleanup, onMount, Show, untrack, type JSX } from "solid-js"

import { diffFileAnnotation, diffPreviewTruncated, fileDiffFiles, missingDiffText, omittedDiffText, OMISSION_REASON_TEXT, removedDirectoryGroups, unlistedFilesText, type FileChangeBody, type FileDiffFile, type FileWritePolicy } from "../../../../../../src/protocol/client/chat/transcript/file-change-body.js"
import { hold, IDLE, READING } from "../../../../../../src/protocol/runtime/reading.js"
import { ReadingView } from "../../../sheets/sheet.js"
import { renderCode } from "./markdown.js"
import { patchMarkup } from "../../../controls/markdown-dom.js"
import { observeVisibility, previewClick } from "./tool-output.js"
import { writeSyntaxPresentation } from "./write-syntax.js"
import type { WriteSyntaxThemeId } from "../../../../../../src/protocol/settings/write-syntax-theme.js"
import type { MutationEvidenceHandle, MutationEvidenceReader, MutationFilesView, MutationPatchView } from "../../../../../../src/protocol/client/chat/transcript/mutation-evidence.js"

function languageFromPath(path?: string): string | undefined {
  const fileName = path?.split(/[\\/]/).at(-1)
  const dot = fileName?.lastIndexOf(".") ?? -1
  return dot > 0 ? fileName?.slice(dot + 1).toLowerCase() : undefined
}

function renderFileDiffLine(text: string, path?: string, syntaxHighlight = false): string {
  return renderCode(text, syntaxHighlight ? languageFromPath(path) : undefined)
}

/** The rows of one file as static markup.
 *
 *  A row carries no behaviour, so one string the browser parses is the cheap
 *  form: expanding a thousand-line change costs one parse rather than a
 *  thousand reactive rows, each with its own memos and effects to build and to
 *  reconcile again on every later change. The mounted file owns its current
 *  markup; earlier streaming revisions are not retained. */
function renderFileDiffRows(rows: FileDiffFile["rows"], path: string | undefined, syntaxHighlight: boolean): string {
  const oldNumbers = !syntaxHighlight && rows.some(row => row.oldLine !== undefined)
  const newNumbers = rows.some(row => row.newLine !== undefined)
  const columns = !oldNumbers && !newNumbers ? " diff-unnumbered" : !syntaxHighlight && oldNumbers !== newNumbers ? " diff-single" : ""
  const number = (line: number | undefined) => `<span class="diff-line-number">${line ?? ""}</span>`
  let html = ""
  let oldLine: number | undefined
  let newLine: number | undefined
  for (const row of rows) {
    const gap = Math.max(
      oldLine !== undefined && row.oldLine !== undefined ? row.oldLine - oldLine - 1 : 0,
      newLine !== undefined && row.newLine !== undefined ? row.newLine - newLine - 1 : 0,
    )
    if (gap > 0) {
      html += `<div class="diff-gap">${gap} unchanged ${gap === 1 ? "line" : "lines"}</div>`
      // Both counters cross the gap, even if its first row is a removal or addition.
      if (oldLine !== undefined) oldLine += gap
      if (newLine !== undefined) newLine += gap
    }
    if (row.oldLine !== undefined) oldLine = row.oldLine
    if (row.newLine !== undefined) newLine = row.newLine
    const kind = row.kind === "remove" ? "del" : row.kind
    const marker = row.kind === "add" ? "+" : row.kind === "remove" ? "-" : " "
    const text = renderFileDiffLine(row.text, path, syntaxHighlight)
    const gutter = (oldNumbers ? number(row.oldLine) : "") + (newNumbers ? number(row.newLine) : "")
    const sign = syntaxHighlight ? "" : `<span class="diff-marker">${marker}</span>`
    html += `<div class="diff-line diff-${syntaxHighlight ? "source" : kind}${columns}">${gutter}${sign}<span${row.partial ? ' class="diff-partial"' : ""}>${text}</span></div>`
  }
  return html
}

type FileDiffProps = {
  body: FileChangeBody
  evidenceReader?: MutationEvidenceReader | undefined
  evidenceOwner?: string
  /** The directory that the owning call ran in, which the evidence's display paths are relative to. */
  evidenceExecutionCwd?: string | undefined
  /** A turn already holds the call's metadata, under `owner`, and discloses only this file. */
  evidenceFile?: { entry: Extract<MutationFilesView["files"][number], { kind: "applied" | "display" }>; owner: string; handle: MutationEvidenceHandle | undefined }
  onOpenFile?: (path: string) => void
  fileExpanded?: (file: Pick<FileDiffFile, "id" | "path">) => boolean
  onToggleFile?: (file: Pick<FileDiffFile, "id" | "path" | "expanded">) => void
  /** The caller draws its own path and action; only the rows render here. */
  hideHeading?: boolean
} & (
  | { writes?: "none"; writeSyntaxTheme?: WriteSyntaxThemeId }
  | { writes: Exclude<FileWritePolicy, "none">; writeSyntaxTheme: WriteSyntaxThemeId }
)

export function FileDiff(props: FileDiffProps) {
  const files = createMemo(() => fileDiffFiles(props.body, props.fileExpanded ?? false, props.writes))
  const referenceBody = () => props.body.kind === "actual" ? props.body : undefined

  return (
    <div class="file-diff">
      <Show when={referenceBody()}>{(body) => <Show when={props.evidenceFile} fallback={<EvidenceDiff {...props} body={body()} />}>{selection =>
        <SelectedEvidenceFile {...props} selection={selection()} />
      }</Show>}</Show>
      <Show when={props.body.kind === "proposed"}>
        <div class="tool-detail">Proposed changes</div>
      </Show>
      <Index each={files()}>{(file) => <DiffFile {...props} file={file()} />}</Index>
    </div>
  )
}

/** Count the reader's publications for one owner, so another owner's bytes re-run nothing here. */
function ownerRevision(reader: () => MutationEvidenceReader | undefined, owner: () => string | undefined) {
  const [revision, setRevision] = createSignal(0)
  createEffect(() => {
    const source = reader()
    const id = owner()
    if (source && id !== undefined) onCleanup(source.onChange(owners => { if (owners === undefined || owners.has(id)) setRevision(value => value + 1) }))
  })
  return revision
}

function EvidenceDiff(props: FileDiffProps & { body: Extract<FileChangeBody, { mutationEvidence: object }> }) {
  const [actualStarted, setActualStarted] = createSignal(false)
  const reader = () => props.evidenceReader
  const identity = createMemo(() => ({
    reader: reader(), owner: props.evidenceOwner, executionCwd: props.evidenceExecutionCwd, manifest: props.body.mutationEvidence.manifest,
  }), undefined, { equals: (a, b) => a.reader === b.reader && a.owner === b.owner && a.executionCwd === b.executionCwd
    && a.manifest.root === b.manifest.root && a.manifest.version === b.manifest.version
    && a.manifest.bytes === b.manifest.bytes && a.manifest.entries === b.manifest.entries })
  const handle = createMemo(() => {
    const { reader: source, owner, executionCwd, manifest } = identity()
    if (source === undefined || owner === undefined) return undefined
    onCleanup(() => source.release(owner))
    return source.open(owner, manifest, { previews: true, executionCwd })
  })
  const revision = ownerRevision(reader, () => props.evidenceOwner)
  createEffect(on(identity, () => setActualStarted(false)))
  const files = createMemo(() => { revision(); return handle()?.files })
  const [visible, setVisible] = createSignal(false)
  let list!: HTMLDivElement
  onMount(() => observeVisibility(list, setVisible))
  createEffect(on([handle, visible], ([current, shown]) => {
    if (shown && current?.files.status === "idle") void current.loadFiles()
  }))
  const pending = () => !actualStarted() && !unavailable() ? props.body.pendingProposal : undefined
  const unavailable = () => handle() === undefined || files()?.status === "unavailable"
  // The end of the list is one node from the first page to the last: before a page, while one loads, and between pages.
  const listEnd = () => {
    const view = files()
    return view === undefined || view.status === "unavailable" || (view.status === "ready" && view.nextOffset === null) ? undefined : view
  }
  type EvidenceEntry = Extract<MutationFilesView["files"][number], { kind: "applied" | "display" }>
  const evidenceEntries = createMemo(() => (files()?.files ?? []).filter((entry): entry is EvidenceEntry => entry.kind === "applied" || entry.kind === "display"))
  // A removed directory shows once, collapsed, and its files show only under it.
  const groups = createMemo(() => removedDirectoryGroups(files()?.files ?? [], evidenceEntries().map(entry => entry.file)))
  const grouped = createMemo(() => new Set(groups().directories.flatMap(group => group.members.map(index => evidenceEntries()[index]))))
  const evidenceFile = (entry: EvidenceEntry) =>
    <EvidenceFile {...props} entry={entry} handle={handle()!} revision={revision()} pending={pending() !== undefined} onBytes={() => setActualStarted(true)} />
  return (
    <div ref={element => { list = element }} class="file-diff">
      <Show when={pending()}>{(body) => <FileDiff {...props} body={body()} />}</Show>
      <For each={files()?.files}>{entry => entry.kind === "applied" || entry.kind === "display"
        ? <Show when={!grouped().has(entry)}>{evidenceFile(entry)}</Show>
        : entry.kind === "removed_directory" ? <Show when={groups().directories.find(group => group.directory === entry)}>{group =>
          <RemovedDirectory {...props} directory={entry} label={group().label} hidden={pending() !== undefined}
            members={() => group().members.map(index => evidenceEntries()[index]!)}
            renderFile={evidenceFile} />}</Show>
        : <div class="mutation-omitted">{entry.kind === "omitted" ? `${entry.displayPath} not shown` : `${entry.path} not applied`} ({entry.kind === "omitted" ? OMISSION_REASON_TEXT[entry.reason] : entry.reason})</div>
      }</For>
      <Show when={unavailable()}><div class="omitted">Change evidence is unavailable</div></Show>
      <Show when={listEnd()}>{view => <DiffContinuation status={view().status} message={view().message} onContinue={() => { void handle()?.loadFiles() }} />}</Show>
      <Show when={pending() === undefined && unlistedFilesText(props.body.mutationEvidence)}>{text => <div class="mutation-omitted">{text()}</div>}</Show>
    </div>
  )
}

/** One removed directory as a collapsed row; its files mount only while it is expanded. */
function RemovedDirectory(props: FileDiffProps & {
  directory: Extract<MutationFilesView["files"][number], { kind: "removed_directory" }>
  label: string
  hidden: boolean
  members: () => readonly Extract<MutationFilesView["files"][number], { kind: "applied" | "display" }>[]
  renderFile: (entry: Extract<MutationFilesView["files"][number], { kind: "applied" | "display" }>) => JSX.Element
}) {
  const key = () => ({ id: `directory:${props.directory.path}`, path: `${props.directory.displayPath}/` })
  const expanded = () => props.fileExpanded?.(key()) ?? false
  return <Show when={!props.hidden}>
    <section class="removed-directory">
      <button class="diff-file-path" aria-expanded={expanded()} disabled={props.onToggleFile === undefined}
        onClick={() => props.onToggleFile?.({ ...key(), expanded: expanded() })}>
        {`${props.label} ${expanded() ? "▾" : "▸"}`}
      </button>
      <Show when={expanded()}><For each={props.members()}>{entry => props.renderFile(entry)}</For></Show>
    </section>
  </Show>
}

function SelectedEvidenceFile(props: FileDiffProps & { selection: NonNullable<FileDiffProps["evidenceFile"]> }) {
  const revision = ownerRevision(() => props.evidenceReader, () => props.selection.owner)
  return <Show when={props.selection.handle} fallback={<div class="omitted">Change evidence is unavailable</div>}>{handle =>
    <EvidenceFile {...props} entry={props.selection.entry} handle={handle()} revision={revision()} pending={false} onBytes={() => {}} />
  }</Show>
}

function EvidenceFile(props: FileDiffProps & {
  entry: Extract<MutationFilesView["files"][number], { kind: "applied" | "display" }>
  handle: MutationEvidenceHandle
  revision: number
  pending: boolean
  onBytes: () => void
}) {
  const truncated = createMemo(() => diffPreviewTruncated(props.entry))
  const patch = createMemo(() => props.handle.patch(props.entry))
  onCleanup(() => patch()?.release())
  const view = createMemo(on([() => props.revision, patch], ([, current]) => current?.view))
  createEffect(on(view, current => {
    if (props.entry.preview !== undefined || current?.text || current?.status === "unavailable" || current?.status === "error" || props.entry.file.patch.kind !== "retained") props.onBytes()
  }))
  const file = createMemo(() => fileDiffFiles(props.body, props.fileExpanded ?? false, props.writes, {
    files: { status: "ready", offset: 0, files: [props.entry], nextOffset: null },
    patch: view(),
  })[0]!)
  let section!: HTMLElement
  // A collapsed file renders its page preview; only an expanded file reads its patch.
  onMount(() => {
    observeVisibility(section, visible => {
      if (visible && file().expanded && patch()?.view.status === "idle") void patch()?.continue(20, 120)
    })
  })
  return <DiffFile {...props} file={file()} hidden={props.pending} sectionRef={element => { section = element }}
    truncated={truncated()} patch={view()} onContinue={() => { void patch()?.continue(20, 120) }} />
}

/** The end of content that loads in parts. It keeps its node while a part loads, and it asks for the next part each
 *  time `status` turns ready while it is in view. A part that failed says why here and waits for Retry. */
function DiffContinuation(props: { status: FileDiffFile["evidenceStatus"]; message: string | undefined; onContinue: () => void }) {
  const more = createMemo(() => props.status === "ready")
  // Each part is another reading, so the reason that one part failed leaves when that part is here.
  const part = createMemo<number>((last) => more() ? last + 1 : last, 0)
  const next = () => hold(IDLE, String(part()), props.status === "error" ? { kind: "failed", cause: props.message } : READING)
  let element!: HTMLDivElement
  onMount(() => {
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) untrack(props.onContinue) })
    onCleanup(() => observer.disconnect())
    // The browser reports a node when its observation starts, and then only when its visibility changes. A part that
    // loads can leave the node in view, so each wait for a part starts the observation again.
    createEffect(() => {
      observer.disconnect()
      if (more()) observer.observe(element)
    })
  })
  return <div ref={mounted => { element = mounted }}>
    <ReadingView of={next()} what="the changes" remark="omitted" onRetry={() => props.onContinue()}>{() => null}</ReadingView>
  </div>
}

function DiffFile(props: FileDiffProps & {
  file: FileDiffFile
  hidden?: boolean
  sectionRef?: (element: HTMLElement) => void
  truncated?: boolean
  patch?: MutationPatchView
  onContinue?: () => void
}) {
  const file = () => props.file
  const annotation = createMemo(() => diffFileAnnotation(file()))
  const rows = createMemo(() => file().rows, [], {
    equals: (previous, next) => previous.length === next.length && previous.every((row, index) => {
      const other = next[index]!
      return row.text === other.text && row.kind === other.kind
        && row.oldLine === other.oldLine && row.newLine === other.newLine && row.partial === other.partial
    }),
  })
  const filePath = createMemo(() => file().path)
  const writesSource = createMemo(() => file().presentation === "write")
  // A Write row scopes its whole body; only an added file among a shell
  // mutation's edits needs its own palette scope.
  const writeSyntax = createMemo(() => props.writes === "added" && writesSource()
    ? writeSyntaxPresentation("create", props.writeSyntaxTheme)
    : { class: undefined, style: undefined })
  const html = createMemo(() => renderFileDiffRows(rows(), filePath(), writesSource()))
  const unavailable = () => file().evidenceStatus === "unavailable"
  const canExpand = () => props.onToggleFile !== undefined && !unavailable()
    && (props.truncated ?? diffPreviewTruncated(file().renderedLines))
  // One end for the first part, each later part and a failure, so a part that loads replaces no node.
  const unread = () => {
    const status = file().evidenceStatus
    return status === "idle" || status === "loading" || status === "error" || (status === "ready" && file().expanded && props.patch?.complete === false)
  }
  const toggle = () => {
    const current = file()
    props.onToggleFile?.(current)
    if (!current.expanded) props.onContinue?.()
  }
  return (
    <section ref={props.sectionRef} class="diff-file" classList={{ "write-syntax": writeSyntax().class !== undefined }} style={writeSyntax().style}>
      <Show when={!props.hidden}>
        <Show when={!props.hideHeading}><header class="diff-file-header">
          <Show when={file().path} fallback={<span class="diff-file-path">Unnamed file</span>}>
            {(path) => (
              <button class="diff-file-path" disabled={props.onOpenFile === undefined} onClick={() => props.onOpenFile?.(file().evidence?.path ?? path())}>
                {path()}
              </button>
            )}
          </Show>
          <Show when={annotation()}>{label => <span class="diff-file-action">{label()}</span>}</Show>
          <Show when={file().movePath}>{(movePath) => <><span class="diff-file-move">to</span><span class="diff-file-path">{movePath()}</span></>}</Show>
        </header></Show>
        <div class="diff" onClick={previewClick(canExpand, toggle)} innerHTML={untrack(html)} ref={element => patchMarkup(element, html)} />
        <Show when={file().sourceOmittedLines > 0}>
          <div class="omitted">{file().sourceOmittedLines} lines not retained</div>
        </Show>
        <Show when={canExpand()}>
          <button class="diff-toggle" aria-expanded={file().expanded} onClick={toggle}>
            {file().expanded ? "Show less" : "Show all"}
          </button>
        </Show>
        <Show when={unread()}><DiffContinuation status={file().evidenceStatus} message={props.patch?.message} onContinue={() => props.onContinue?.()} /></Show>
      </Show>
      <Show when={unavailable()}><div class="omitted">{missingDiffText(file())}</div></Show>
      <Show when={file().evidenceStatus === "omitted" && file().omissionReason}>{reason => <div class="mutation-omitted">not shown ({omittedDiffText(file(), reason())})</div>}</Show>
    </section>
  )
}
