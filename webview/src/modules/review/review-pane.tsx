import { Key, keyArray } from "@solid-primitives/keyed"
import { createComputed, createMemo, createSignal, on, onCleanup, onMount, Show } from "solid-js"

import { treeOf, type TreeNode } from "../../../../src/protocol/git/diff/tree-model.js"
import { Icon, ICONS } from "../../app/controls/icons.js"
import { keyedRows } from "../../app/controls/keyed-rows.js"
import type { ReviewComment, ReviewFile, ReviewRepository } from "../../../../src/protocol/modules/review/index.js"
import { createReviewFile, FileDiff, type FileActions } from "./file-diff.js"
import { CommentCard } from "./comments.js"
import { spanLabel } from "./patch-lines.js"
import { createReadingHold } from "./reading-hold.js"
import "./review.css"

/** The height of a row, which has to fit a line of code, and a fingertip on a touch screen. */
const ROW_HEIGHT = 20
const TOUCH_ROW_HEIGHT = 28

const FILE_MARK = { A: "M6 9h4M8 7v4", D: "M6 9h4", M: "M6 8h4M8 6v4M6 12h4", R: "M6 9h4M8 7l2 2-2 2" }

/** The changed files of a review in one scroller, with the comments on their lines. New `files` patch the page in
 *  place: the reader's line, an open form, its text and its focus all stay. */
export function ReviewPane(props: {
  readonly files: readonly ReviewFile[]
  readonly empty?: string
  readonly comments: readonly ReviewComment[]
  readonly actions: FileActions
  readonly folders: ReviewRepository["folders"]
  readonly openFolder: (path: string) => void
  readonly hidden?: boolean
}) {
  let scroller!: HTMLDivElement
  const [split, setSplit] = createSignal(false)
  const switchMode = (value: boolean) => {
    const restore = reading.hold()
    setSplit(value)
    restore()
  }
  const touch = globalThis.matchMedia?.("(pointer: coarse)").matches === true
  const reading = createReadingHold(() => scroller, () => content)
  let content!: HTMLDivElement
  // Runs before the page changes. The microtask runs after it, and before the browser paints. Refreshes that come
  // before the microtask share its hold, because by then the page already stands at another place.
  let held: (() => void) | undefined
  const holdChange = () => {
    if (held) return
    const restore = reading.hold()
    held = restore
    queueMicrotask(() => { if (held === restore) { held = undefined; restore() } })
  }
  createComputed(on([() => props.files, () => props.comments], holdChange, { defer: true }))
  // Versioned files can leave one scope and return in another. Keep their forms and anchors mounted after visible files.
  const resident = createMemo<readonly ReviewFile[]>(previous => {
    const paths = new Set(props.files.map(file => file.path))
    return [...props.files, ...previous.filter(file => !paths.has(file.path))]
  }, [])
  const entries = keyArray(resident, file => file.path, createReviewFile)
  const files = createMemo(() => entries().slice(0, props.files.length))
  const [picked, setPicked] = createSignal<string>()
  const count = createMemo(() => props.folders.reduce((total, folder) => total + folder.files, files().length))
  const single = () => count() > 100
  const selected = createMemo(() => files().find(entry => entry.file().path === picked()) ?? files()[0])
  const mounted = createMemo<ReturnType<typeof createReviewFile>[]>(previous => {
    const kept = new Set(previous)
    return entries().filter((entry, index) => kept.has(entry) || (single() ? entry === selected() : index < props.files.length))
  }, [])
  const indexes = createMemo(() => new Map(files().map((entry, index) => [entry.file().path, index])))
  const outside = createMemo(() => {
    const paths = new Set(mounted().map(entry => entry.file().path))
    return props.comments.filter(comment => !paths.has(comment.anchor.path) && !indexes().has(comment.anchor.path))
  })
  const viewed = createMemo(() => files().filter(entry => entry.viewed()).length)
  const [showFiles, setShowFiles] = createSignal(false)
  const [active, setActive] = createSignal(0)
  const [query, setQuery] = createSignal("")
  const [unviewed, setUnviewed] = createSignal(false)
  const [closed, setClosed] = createSignal(new Set<string>())
  const [closedMatches, setClosedMatches] = createSignal(new Set<string>())
  const filtered = () => !!query().trim() || unviewed()
  const folded = () => filtered() ? closedMatches() : closed()
  const tree = createMemo(() => {
    const term = query().trim().toLowerCase()
    const matches = files().filter(entry => entry.file().path.toLowerCase().includes(term) && (!unviewed() || !entry.viewed()))
    return treeOf({ files: matches.map(entry => entry.file()), folders: props.folders.filter(folder => folder.path.toLowerCase().includes(term)), cut: false }, undefined)
  })
  const rows = createMemo(() => {
    const visible: { node: TreeNode; depth: number; index: number; entry: ReturnType<typeof createReviewFile> | undefined }[] = []
    const walk = (nodes: readonly TreeNode[], depth: number) => {
      for (const node of nodes) {
        const index = indexes().get(node.path) ?? -1
        visible.push({ node, depth, index, entry: files()[index] })
        if (node.kind === "folder" && !folded().has(node.path)) walk(node.children, depth + 1)
      }
    }
    walk(tree(), 0)
    return visible
  })
  onMount(() => {
    onCleanup(reading.watch(() => {
      held = undefined
      if (single()) return
      const top = reading.view.top
      // The header at the reading edge owns the highlight until it scrolls out.
      let low = 0
      let high = Math.min(content.children.length, files().length)
      while (low < high) {
        const mid = Math.floor((low + high) / 2)
        if (content.children[mid]!.getBoundingClientRect().bottom <= top) low = mid + 1
        else high = mid
      }
      setActive(low)
    }))
  })
  return (
    <div class="review-layout" hidden={props.hidden}>
      <nav class="review-tools" aria-label="Review options">
        <button class="review-list-toggle" type="button" aria-expanded={showFiles()}
          onClick={() => { setShowFiles(value => !value) }}>Files <span>{count()}</span></button>
        <strong class="review-list-title">Files changed <span>{count()}</span></strong>
        <span class="review-progress">{viewed()} of {count()} viewed</span>
        <div class="review-modes">
          <button type="button" aria-pressed={!split()} onClick={() => { switchMode(false) }}>Unified</button>
          <button type="button" aria-pressed={split()} onClick={() => { switchMode(true) }}>Split</button>
        </div>
      </nav>
      <nav class="review-list" aria-label="Changed files" data-open={showFiles() || undefined}>
        <div class="review-filter">
          <label>
            <Icon path={ICONS.search} size={17} />
            <input type="search" placeholder="Filter files…" aria-label="Filter files" value={query()}
              onInput={event => { setQuery(event.currentTarget.value); setClosedMatches(new Set<string>()) }} />
          </label>
          <button type="button" aria-label="Show only unviewed files" title="Show only unviewed files" aria-pressed={unviewed()}
            onClick={() => { setUnviewed(value => !value); setClosedMatches(new Set<string>()) }}>
            <Icon path="M1 4h14M4 8h8M6.5 12h3" size={17} />
          </button>
        </div>
        <div class="review-tree" ref={root => {
          keyedRows(root, rows, row => `${row.node.kind}:${row.node.path}`, row => {
            const node = () => row().node
            const path = () => node().path
            const folderSize = () => { const current = node(); return current.kind === "new" ? current.files : undefined }
            const folder = () => node().kind !== "file"
            const index = () => row().index
            const entry = () => row().entry!
            const open = () => node().kind !== "new" && !folded().has(path())
            const choose = () => {
              if (node().kind === "new") { props.openFolder(path()); return }
              if (folder()) {
                const next = new Set(folded())
                if (open()) next.add(path())
                else next.delete(path())
                if (filtered()) setClosedMatches(next)
                else setClosed(next)
                return
              }
              entry().setFolded(false)
              setShowFiles(false)
              setPicked(path())
              content.children[mounted().indexOf(entry())]?.scrollIntoView({ block: "start" })
              setActive(index())
            }
            return <button type="button" class="review-jump" title={path()} onClick={choose}
              style={{ "--depth": String(row().depth) }} aria-expanded={folder() ? open() : undefined}
              aria-current={!folder() && (single() ? selected() === entry() : active() === index()) ? "location" : undefined}>
              <Show when={folder()} fallback={
                <span class="review-file-icon" data-status={entry().status()} role="img" aria-label={entry().word()}>
                  <Icon size={18} path={ICONS.file + FILE_MARK[entry().status()]} />
                </span>
              }>
                <Icon path={open() ? ICONS.chevronDown : ICONS.chevronRight} size={14} />
                <span class="review-folder-icon"><Icon size={17} path="M.5 1.5h5l2 2h7V5H2L.5 14zM2.8 6H16l-1.6 8H1.4z" /></span>
              </Show>
              <span class="review-name">{node().name}</span>
              <Show when={node().kind === "new"}>{folderSize()} files</Show>
              <Show when={!folder() && entry().viewed()}><span class="review-check" role="img" aria-label="Viewed" /></Show>
            </button>
          })
        }} />
        <Show when={files().length > 0 && !rows().length}><p class="review-empty">No matching files</p></Show>
      </nav>
      <div ref={element => { scroller = element }} class="review-pane">
        <Show when={!files().length && props.folders.length}><p class="review-empty">Open a folder in Files to review its changes.</p></Show>
        <Show when={!count()}><p class="review-empty" role="status">{props.empty ?? "No changes to review."}</p></Show>
        <div ref={element => {
          content = element
          keyedRows(element, mounted, entry => entry.file().path, entry => (
            <FileDiff missing={!indexes().has(entry().file().path)}
              hidden={props.hidden || (single() && selected() !== entry() && indexes().has(entry().file().path))}
              actions={props.actions} holdChange={holdChange} model={entry()} split={split()} comments={props.comments.filter(comment => comment.anchor.path === entry().file().path)} reading={reading}
              rowHeight={touch ? TOUCH_ROW_HEIGHT : ROW_HEIGHT} touch={touch} />
          ))
        }} class="review-files" />
        <Key each={outside()} by="id">{comment => <section class="review-files">
          <h3 class="review-path">{comment().anchor.path}</h3>
          <CommentCard actions={props.actions} comment={comment()} label={spanLabel(comment().anchor)} detached />
        </section>}</Key>
      </div>
    </div>
  )
}
