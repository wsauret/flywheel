import { createEffect, createMemo, createSignal, on, type Accessor } from "solid-js"
import type { ListModalKeyEvent } from "../../components/modal/select/modal-list-keys.js"
import { createControlledTextEditor, SINGLE_LINE_TEXT_ENTRY_POLICY } from "../../terminal/keymap/text-entry.js"
import { fileKey, inOrder, type OrderedReview, type ReviewFile } from "./source.js"

const STATUS = { added: "Added", modified: "Modified", deleted: "Deleted", renamed: "Renamed", copied: "Copied", typechange: "New type" } as const
export const TOOLBAR_ROWS = 4

interface FileListInput {
  readonly opened: Accessor<OrderedReview>
  readonly viewed: (file: ReviewFile) => boolean
  readonly canFocus: () => boolean
  readonly height: Accessor<number>
  /** The file that the diff's cursor is in. */
  readonly currentPath: Accessor<string>
  readonly openFile: (path: string) => void
  readonly expand: (folder: OrderedReview["folders"][number]) => void
}

/** The filtered tree shares the cursor with the diff until the list takes focus. */
export function createFileList(input: FileListInput) {
  const [focused, setFocused] = createSignal(false)
  const [chosen, setChosen] = createSignal("")
  const [filter, setFilter] = createSignal("")
  const [status, setStatus] = createSignal<ReviewFile["status"]>()
  const [unviewed, setUnviewed] = createSignal(false)
  const [closed, setClosed] = createSignal<ReadonlySet<string>>(new Set())
  const [closedMatches, setClosedMatches] = createSignal<ReadonlySet<string>>(new Set())
  const statuses = createMemo(() => [...new Set(input.opened().files.map((file) => file.status))].sort())
  const activeStatus = () => { const value = status(); return value && statuses().includes(value) ? value : undefined }
  const filtered = () => !!(filter().trim() || activeStatus() || unviewed())
  const folded = () => filtered() ? closedMatches() : closed()
  const [filtering, setFiltering] = createSignal(false)
  const [start, setStart] = createSignal(0)
  const editor = createControlledTextEditor({ value: filter, setValue: setFilter, policy: SINGLE_LINE_TEXT_ENTRY_POLICY })

  // A filter can remove a fork. Compact the remaining paths just like an unfiltered tree.
  const matches = createMemo(() => {
    const opened = input.opened()
    if (!filtered()) return opened.tree
    const words = filter().trim().toLowerCase()
    const kind = activeStatus()
    const files = opened.files.filter((file) => (!kind || file.status === kind)
      && (!unviewed() || !input.viewed(file)) && file.path.toLowerCase().includes(words))
    return inOrder(files, opened.folders.filter(folder => folder.path.toLowerCase().includes(words))).tree
  })
  const rows = createMemo(() => {
    let hidden = Infinity
    return matches().filter((row) => {
      if (row.depth > hidden) return false
      hidden = row.kind === "folder" && folded().has(row.key) ? row.depth : Infinity
      return true
    })
  })
  const fileRows = createMemo(() => Math.max(1, input.height() - TOOLBAR_ROWS))
  const top = createMemo(() => Math.max(0, Math.min(start(), rows().length - fileRows())))
  const stops = createMemo(() => rows().flatMap(row => row.kind === "heading" ? [] : [row.key]))
  // A filter can hide the chosen file. The first file that matches then takes the cursor.
  const cursor = createMemo(() => {
    if (!focused()) return fileKey(input.currentPath())
    if (stops().includes(chosen())) return chosen()
    return rows().find((row) => row.kind === "file")?.key ?? stops()[0] ?? ""
  })
  const into = (row: number, from: number, size: number) => Math.max(row - size + 1, Math.min(from, row))
  const reveal = (key: string) => {
    const row = rows().findIndex((found) => found.key === key)
    // The folder or the heading of a file comes into view with it.
    if (row >= 0) setStart(into(row, into((rows()[row - 1]?.kind ?? "file") !== "file" ? row - 1 : row, top(), fileRows()), fileRows()))
  }
  createEffect(on([cursor, input.height, rows], ([key]) => { reveal(key) }))
  const moveTo = (key: string | undefined) => { if (key !== undefined) setChosen(key) }
  const move = (by: number) => {
    const at = stops().indexOf(cursor())
    moveTo(stops()[Math.max(0, Math.min(at + by, stops().length - 1))])
  }
  const open = (key = cursor()) => {
    if (!input.canFocus()) return
    const row = rows().find(found => found.key === key)
    if (row?.kind === "file") input.openFile(row.path)
    else if (row?.kind === "folder" && row.lazy) input.expand(row.lazy)
    else if (row?.kind === "folder") {
      const next = new Set(folded())
      if (!next.delete(row.key)) next.add(row.key)
      setChosen(key)
      setFiltering(false)
      setFocused(true)
      if (filtered()) setClosedMatches(next)
      else setClosed(next)
    }
  }

  const focus = (on_: boolean) => {
    setFiltering(false)
    if (on_) setChosen(fileKey(input.currentPath()))
    setFocused(on_)
  }
  const beginFilter = () => {
    if (!input.canFocus()) return false
    focus(true)
    setClosedMatches(new Set<string>())
    return true
  }

  /** The keys while the filter is typed. They never act on the list. */
  const filterKey = (event: ListModalKeyEvent) => {
    const name = event.name.toLowerCase()
    if (name === "up" || name === "down") { setFiltering(false); return }
    const result = editor.handleKey(event)
    if (result === "cancel") setFilter("")
    if (result === "cancel" || result === "submit") {
      setFiltering(false)
      moveTo(cursor())
    }
  }
  return {
    rows, fileRows, top, cursor, filter, filtering, filtered, focused, folded, focus, unviewed, open, move, filterKey,
    presentation: editor.presentation,
    paste: (text: string) => { if (filtering()) editor.handlePaste(text) },
    statusLabel: () => { const kind = activeStatus(); return kind && STATUS[kind] },
    cycleStatus: () => {
      if (!beginFilter()) return
      const kind = activeStatus()
      setStatus(statuses()[kind ? statuses().indexOf(kind) + 1 : 0])
    },
    toggleUnviewed: () => { if (beginFilter()) setUnviewed(value => !value) },
    first: () => moveTo(stops()[0]),
    last: () => moveTo(stops().at(-1)),
    page: (by: 1 | -1) => move(by * Math.max(1, fileRows() - 1)),
    startFilter: () => { if (beginFilter()) { setFiltering(true); editor.resetEphemeralState() } },
    /** Takes back the innermost thing of the list. False when nothing is left. */
    back: (): boolean => {
      if (!filtered()) return false
      setFilter("")
      setStatus(undefined)
      setUnviewed(false)
      return true
    },
    scroll: (rowsBy: number) => setStart(top() + rowsBy),
  }
}
