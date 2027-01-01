import { Key } from "@solid-primitives/keyed"
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack, type JSX } from "solid-js"

import { diffFileAnnotation, diffPreviewTruncated, fileDiffFiles, missingDiffText, omittedDiffText, OMISSION_REASON_TEXT, removedDirectoryGroups, unlistedFilesText, type FileChangeBody, type FileDiffFile, type FileWritePolicy } from "../../../../../../src/protocol/client/chat/transcript/file-change-body.js"
import { hold, IDLE, READING } from "../../../../../../src/protocol/runtime/reading.js"
import { ReadingView } from "../../../sheets/sheet.js"
import { renderCode } from "./markdown.js"
import { patchMarkup } from "../../../controls/markdown-dom.js"
import { patchDiffLines } from "./diff-lines.js"
import { observeVisibility, previewClick } from "./tool-output.js"
import { writeSyntaxPresentation } from "./write-syntax.js"
import type { WriteSyntaxThemeId } from "../../../../../../src/protocol/settings/write-syntax-theme.js"
import type { MutationEvidenceHandle, MutationEvidenceReader, MutationFilesView } from "../../../../../../src/protocol/client/chat/transcript/mutation-evidence.js"

export function languageFromPath(path?: string): string | undefined {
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
  onOpenFile?: (path: string) => void
  fileExpanded?: (file: Pick<FileDiffFile, "id" | "path">) => boolean
  onToggleFile?: (file: Pick<FileDiffFile, "id" | "path" | "expanded">) => void
} & (
  | { writes?: "none"; writeSyntaxTheme?: WriteSyntaxThemeId }
  | { writes: Exclude<FileWritePolicy, "none">; writeSyntaxTheme: WriteSyntaxThemeId }
)

type LandedEntry = Extract<MutationFilesView["files"][number], { kind: "applied" | "display" }>
type RemovedDirectoryEntry = Extract<MutationFilesView["files"][number], { kind: "removed_directory" }>

/** Where the lines of one changed file come from now. */
type ChangedFile =
  | { readonly kind: "proposed"; readonly file: FileDiffFile }
  | { readonly kind: "landed"; readonly entry: LandedEntry; readonly handle: MutationEvidenceHandle }

/** One part of the list of a change. `key` stays while the part does, also when a proposed file lands. */
type ChangePart = { readonly key: string } & (
  | { readonly kind: "file"; readonly path: string | undefined; readonly source: ChangedFile }
  | { readonly kind: "directory"; readonly directory: RemovedDirectoryEntry; readonly label: string; readonly members: readonly LandedEntry[] }
  | { readonly kind: "note"; readonly text: string }
)

/** The files of a change, from its proposal until its evidence lists them. One list owns both, so a file that lands
 *  keeps its node, and its lines change in place (PI-INTERACTION-062). */
export function FileDiff(props: FileDiffProps) {
  const reader = () => props.evidenceReader
  const evidence = () => props.body.kind === "actual" ? props.body.mutationEvidence : undefined
  const identity = createMemo(() => ({
    reader: reader(), owner: props.evidenceOwner, executionCwd: props.evidenceExecutionCwd, manifest: evidence()?.manifest,
  }), undefined, { equals: (a, b) => a.reader === b.reader && a.owner === b.owner && a.executionCwd === b.executionCwd
    && a.manifest?.root === b.manifest?.root && a.manifest?.version === b.manifest?.version
    && a.manifest?.bytes === b.manifest?.bytes && a.manifest?.entries === b.manifest?.entries })
  const handle = createMemo(() => {
    const { reader: source, owner, executionCwd, manifest } = identity()
    if (source === undefined || owner === undefined || manifest === undefined) return undefined
    onCleanup(() => source.release(owner))
    return source.open(owner, manifest, { previews: true, executionCwd })
  })
  const revision = ownerRevision(reader, () => props.evidenceOwner)
  const listed = createMemo(() => { revision(); return handle()?.files })
  let list!: HTMLDivElement
  createEffect(on(handle, current => {
    if (current) observeVisibility(list, visible => { if (visible && current.files.status === "idle") void current.loadFiles() })
  }))
  const unavailable = () => evidence() !== undefined && (handle() === undefined || listed()?.status === "unavailable")
  /** The proposal, until the evidence lists what landed or cannot. */
  const proposal = createMemo(() => {
    if (props.body.kind === "proposed") return props.body
    return props.body.kind === "actual" && !unavailable() && !listed()?.files.length ? props.body.pendingProposal : undefined
  })
  const proposedParts = (body: FileChangeBody): ChangePart[] => fileDiffFiles(body, props.fileExpanded ?? false, props.writes)
    .map(file => ({ key: file.id, kind: "file", path: file.path, source: { kind: "proposed", file } }))
  const landedParts = (shown: readonly ChangePart[], view: MutationFilesView, current: MutationEvidenceHandle): ChangePart[] => {
    const keys = new Map<string, string[]>()
    for (const part of shown) if (part.kind === "file" && part.path) keys.set(part.path, [...keys.get(part.path) ?? [], part.key])
    const entries = view.files.filter((entry): entry is LandedEntry => entry.kind === "applied" || entry.kind === "display")
    // A removed directory shows once, collapsed, and its files show only under it.
    const groups = removedDirectoryGroups(view.files, entries.map(entry => entry.file))
    const grouped = new Set(groups.directories.flatMap(group => group.members.map(member => entries[member])))
    const landed = view.files.flatMap((entry, index): ChangePart[] => {
      // Pages only add entries at the end, so a place in the list names an entry that no proposal named.
      const key = `landed:${index}`
      if (entry.kind === "applied" || entry.kind === "display") {
        const { displayPath } = entry.file
        return grouped.has(entry) ? [] : [{
          key: keys.get(displayPath)?.shift() ?? key, kind: "file", path: displayPath, source: { kind: "landed", entry, handle: current },
        }]
      }
      if (entry.kind === "removed_directory") return groups.directories.filter(group => group.directory === entry)
        .map(group => ({ key, kind: "directory", directory: entry, label: group.label, members: group.members.map(member => entries[member]!) }))
      return [{ key, kind: "note",
        text: entry.kind === "omitted" ? `${entry.displayPath} not shown (${OMISSION_REASON_TEXT[entry.reason]})` : `${entry.path} not applied (${entry.reason})` }]
    })
    // The parts on screen keep their order, because a node that moves loses its focus and its selection.
    const places = new Map(shown.map((part, index) => [part.key, index]))
    const place = (part: ChangePart) => places.get(part.key) ?? shown.length
    return landed.toSorted((a, b) => place(a) - place(b))
  }
  const parts = createMemo<readonly ChangePart[]>(shown => {
    const proposed = proposal()
    if (proposed) return proposedParts(proposed)
    const view = listed()
    const current = handle()
    return view && current ? landedParts(shown, view, current) : []
  }, [])
  // The end of the list is one node from the first page to the last: before a page, while one loads, and between pages.
  const listEnd = () => {
    const view = listed()
    return view === undefined || view.status === "unavailable" || (view.status === "ready" && view.nextOffset === null) ? undefined : view
  }
  const asFile = (part: ChangePart) => part.kind === "file" ? part : undefined
  const asDirectory = (part: ChangePart) => part.kind === "directory" ? part : undefined
  const asNote = (part: ChangePart) => part.kind === "note" ? part : undefined

  return (
    <div ref={element => { list = element }} class="file-diff">
      <Show when={proposal() !== undefined && parts().length === 0}><div class="tool-detail">Proposed changes</div></Show>
      <Key each={parts()} by="key">{(part, index) => <>
        <Show when={asFile(part())}>{file => <DiffFile {...props} source={file().source} revision={revision()} first={index() === 0} />}</Show>
        <Show when={asDirectory(part())}>{directory => <RemovedDirectory {...props} directory={directory().directory} label={directory().label} members={directory().members}
          renderFile={entry => <DiffFile {...props} source={{ kind: "landed", entry, handle: handle()! }} revision={revision()} />} />}</Show>
        <Show when={asNote(part())}>{note => <div class="mutation-omitted">{note().text}</div>}</Show>
      </>}</Key>
      <Show when={unavailable()}><div class="omitted">Change evidence is unavailable</div></Show>
      <Show when={listEnd()}>{view => <DiffContinuation status={view().status} message={view().message} onContinue={() => { void handle()?.loadFiles() }} />}</Show>
      <Show when={proposal() === undefined && evidence()}>{landed => <Show when={unlistedFilesText(landed())}>{text => <div class="mutation-omitted">{text()}</div>}</Show>}</Show>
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

/** One removed directory as a collapsed row; its files mount only while it is expanded. */
function RemovedDirectory(props: FileDiffProps & {
  directory: RemovedDirectoryEntry
  label: string
  members: readonly LandedEntry[]
  renderFile: (entry: LandedEntry) => JSX.Element
}) {
  const key = () => ({ id: `directory:${props.directory.path}`, path: `${props.directory.displayPath}/` })
  const expanded = () => props.fileExpanded?.(key()) ?? false
  return <section class="removed-directory">
    <button class="diff-file-path" aria-expanded={expanded()} disabled={props.onToggleFile === undefined}
      onClick={() => props.onToggleFile?.({ ...key(), expanded: expanded() })}>
      {`${props.label} ${expanded() ? "▾" : "▸"}`}
    </button>
    <Show when={expanded()}><For each={props.members}>{entry => props.renderFile(entry)}</For></Show>
  </section>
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

/** One changed file. Its lines come from the proposal first and from the landed patch later. */
function DiffFile(props: FileDiffProps & {
  source: ChangedFile
  /** Counts what the evidence reader published for this change. */
  revision: number
  /** The first file names the state of the whole list, on its own row, so no line moves when that name leaves. */
  first?: boolean
}) {
  const proposed = () => props.source.kind === "proposed" ? props.source.file : undefined
  const handle = createMemo(() => props.source.kind === "landed" ? props.source.handle : undefined)
  const entry = createMemo(() => props.source.kind === "landed" ? props.source.entry : undefined)
  const patch = createMemo(() => {
    const landed = entry()
    return landed && handle()?.patch(landed)
  })
  onCleanup(() => patch()?.release())
  const view = createMemo(on([() => props.revision, patch], ([, current]) => current?.view))
  const file = createMemo(() => {
    const landed = entry()
    return proposed() ?? fileDiffFiles(props.body, props.fileExpanded ?? false, props.writes, {
      files: { status: "ready", offset: 0, files: landed ? [landed] : [], nextOffset: null },
      patch: view(),
    })[0]!
  })
  const readOn = () => { void patch()?.continue(20, 120) }
  let section!: HTMLElement
  // A collapsed file renders its page preview; only an expanded file reads its patch.
  createEffect(on(patch, current => {
    if (current) observeVisibility(section, visible => { if (visible && file().expanded && current.view.status === "idle") readOn() })
  }))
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
    && diffPreviewTruncated(entry() ?? file().renderedLines)
  // One end for the first part, each later part and a failure, so a part that loads replaces no node.
  const unread = () => {
    const status = file().evidenceStatus
    return status === "idle" || status === "loading" || status === "error" || (status === "ready" && file().expanded && view()?.complete === false)
  }
  const toggle = () => {
    const current = file()
    props.onToggleFile?.(current)
    if (!current.expanded) readOn()
  }
  return (
    <section ref={element => { section = element }} class="diff-file" classList={{ "write-syntax": writeSyntax().class !== undefined }} style={writeSyntax().style}>
      <header class="diff-file-header">
        <Show when={file().path} fallback={<span class="diff-file-path">Unnamed file</span>}>
          {(path) => (
            <button class="diff-file-path" disabled={props.onOpenFile === undefined} onClick={() => props.onOpenFile?.(file().evidence?.path ?? path())}>
              {path()}
            </button>
          )}
        </Show>
        <Show when={annotation()}>{label => <span class="diff-file-action">{label()}</span>}</Show>
        <Show when={file().movePath}>{(movePath) => <><span class="diff-file-move">to</span><span class="diff-file-path">{movePath()}</span></>}</Show>
        <Show when={props.first && proposed()}><span class="diff-file-action">Proposed changes</span></Show>
      </header>
      <div class="diff" onClick={previewClick(canExpand, toggle)} innerHTML={untrack(html)} ref={element => patchMarkup(element, html, patchDiffLines)} />
      <Show when={file().sourceOmittedLines > 0}>
        <div class="omitted">{file().sourceOmittedLines} lines not retained</div>
      </Show>
      <Show when={canExpand()}>
        <button class="diff-toggle" aria-expanded={file().expanded} onClick={toggle}>
          {file().expanded ? "Show less" : "Show all"}
        </button>
      </Show>
      <Show when={unread()}><DiffContinuation status={file().evidenceStatus} message={view()?.message} onContinue={readOn} /></Show>
      <Show when={unavailable()}><div class="omitted">{missingDiffText(file())}</div></Show>
      <Show when={file().evidenceStatus === "omitted" && file().omissionReason}>{reason => <div class="mutation-omitted">not shown ({omittedDiffText(file(), reason())})</div>}</Show>
    </section>
  )
}
