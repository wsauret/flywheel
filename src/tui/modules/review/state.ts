import type { TextareaRenderable } from "@opentui/core"
import { batch, createEffect, createMemo, createSignal, mapArray, on, onCleanup, type Accessor } from "solid-js"
import { isOutdated, placeComments, QUOTE_LINES_MAX, type ReviewAnchor } from "../../../protocol/modules/review/anchors.js"
import type { ReviewClient } from "../../../protocol/modules/review/client.js"
import type { ReviewComment, ReviewResult, ReviewScope, ReviewViewState } from "../../../protocol/modules/review/index.js"
import { IDLE, isReading, newestAttempt } from "../../../protocol/runtime/reading.js"
import { COMMENT_LIMIT, spanWords } from "./comment.js"
import { createFileColumn, headerKey, pathOf, type OpenBox } from "./files.js"
import { createFileList } from "./file-list.js"
import { isChanged, type GapEntry } from "./file-rows.js"
import { reviewGeometry, type Item, type Placed } from "./layout.js"
import { createMarkedText } from "./marked-text.js"
import { createPlace } from "./place.js"
import { createSource, displayPath, type ReviewFile } from "./source.js"

/** What the box writes: a new comment, or the text of a saved one. */
interface Target {
  readonly id: string | undefined
  readonly requestId: string
  readonly revision: number
  readonly anchor: ReviewAnchor
  readonly repositoryId: string
  readonly rawPath: string
}

/** What lies over the diff. */
export type Sheet =
  | { readonly kind: "send"; readonly chosen: number | undefined }
  | { readonly kind: "keys" }

export interface ReviewHost {
  readonly sessionId: string
  readonly connect: (changed: () => void) => ReviewClient
  readonly view: Accessor<ReviewViewState | null | undefined>
  readonly atRest: Accessor<boolean | undefined>
  readonly terminal: Accessor<{ readonly width: number; readonly height: number }>
  /** Copies text and answers what to tell the person. */
  readonly copy: (text: string) => Promise<string>
  readonly close: () => void
}

const targetKey = ({ id, repositoryId, rawPath, anchor }: Target): string => id ?? JSON.stringify([repositoryId, rawPath, anchor.side, anchor.line, anchor.quote])

/** The state of one opened review. It knows the height of every block, so each action finds its place without a layout. */
export function createReviewState(host: ReviewHost) {
  const [state, setState] = createSignal<ReturnType<ReviewClient["state"]>>()
  const [notice, setNotice] = createSignal<string>()
  const say = (words: string) => { setNotice(words) }
  const client = host.connect(() => setState(client.state()))
  const reading = createMemo(() => state()?.reading ?? IDLE)
  const frame = createMemo(() => state()?.frame ?? null)
  const source = createSource(client, frame, say)
  const { opened } = source
  const [busy, setBusy] = createSignal(false)
  const [picked, setPicked] = createSignal<string>()
  const [activeTarget, setEditing] = createSignal<Target>()
  const target = createMemo(() => {
    const current = activeTarget()
    return current && { ...current, anchor: { ...current.anchor, path: displayPath(frame(), current.repositoryId, current.rawPath) } }
  })
  const comments = createMemo(() => (state()?.view?.comments ?? []).map(comment => ({
    ...comment, anchor: { ...comment.anchor, path: displayPath(frame(), comment.repositoryId, comment.anchor.path) },
  })))
  const [text, setText] = createSignal("")
  const [sheet, setSheet] = createSignal<Sheet>()
  const [selecting, setSelecting] = createSignal(false)
  const unsaved = new Map<string, string>()
  let input: TextareaRenderable | undefined
  let deleting: string | undefined

  const diff = () => opened().scope ?? "all"
  const geometry = createMemo(() => reviewGeometry(host.terminal().width, host.terminal().height))
  const box = createMemo((): OpenBox | undefined => {
    const current = target()
    if (!current) return undefined
    return { ...current, heading: `${current.id === undefined ? "Comment" : "Edit comment"} on ${spanWords(current.anchor)}` }
  })

  const single = () => opened().files.length > 100
  const displayed = createMemo(() => {
    const all = opened().files
    const path = target()?.anchor.path ?? picked()
    const selected = all.find(file => file.path === path) ?? all[0]
    const files: ReviewFile[] = single() && selected ? [selected] : [...all]
    // A missing file has a place for its quotes, but is never in the file list or a Finish request.
    const present = new Set(all.map(file => file.path))
    const current = target()
    for (const { anchor, repositoryId } of current ? [...comments(), current] : comments()) {
      if (present.has(anchor.path)) continue
      present.add(anchor.path)
      files.push({ repositoryId, path: anchor.path, rawPath: anchor.path, id: "", version: "", missing: true, patch: "",
        status: "modified", binary: false, additions: 0, deletions: 0 })
    }
    return files
  })
  const loaded = mapArray(displayed, file => createMemo<ReviewFile>(() => {
    const result = source.patch(file)?.answer
    if (!result) return file
    return result.ok ? { ...file, patch: result.value.text, cut: result.value.cut, held: !source.fresh(file) } : { ...file, error: result.error }
  }))
  const hydrated = createMemo(() => loaded().map(read => read()))
  const outdated = (comment: ReviewComment) => isOutdated(frame(), comment)
  const column = createFileColumn({ outdated, all: () => opened().files, files: hydrated, comments, box, boxText: text, width: () => geometry().diffWidth })
  const place = createPlace(column.column, () => geometry().height, diff)
  const marked = createMarkedText(column.column)

  const currentPath = createMemo(() => pathOf(place.cursorKey()))
  const drafts = createMemo(() => comments().filter(({ sent }) => !sent))
  const viewedCount = createMemo(() => opened().files.filter(column.viewedFile).length)

  const boxKey = () => { const editing = box(); return editing && `${editing.anchor.path}\0${editing.requestId}` }
  const boxItem = () => { const key = boxKey(); return key === undefined ? undefined : column.column().get(key) }

  /** The blocks on screen. The box stays mounted while the person scrolls away, so it keeps its text, caret, and focus. */
  const visible = createMemo((): readonly { readonly item: Item; readonly y: number }[] => {
    const from = place.top()
    const shown: { item: Item; y: number }[] = []
    for (const { item, row } of column.column().walk(from, 1)) {
      if (row >= from + geometry().height) break
      shown.push({ item, y: row - from })
    }
    const writing = boxItem()
    if (writing && !shown.some(({ item }) => item.key === writing.item.key)) shown.push({ item: writing.item, y: writing.row - from })
    return shown
  })
  /** The file whose header stays at the top while its own row is above the screen. */
  const pinned = createMemo(() => {
    const first = column.column().at(place.top())?.item
    return first === undefined || first.kind === "file" || first.kind === "space" ? undefined : pathOf(first.key)
  })
  /** The caret is the terminal's own, which no box clips, so it hides while a part of the box is out of view. */
  const boxInView = createMemo(() => {
    const writing = boxItem()
    if (!writing || sheet()) return false
    const y = writing.row - place.top()
    return y >= 1 && y + writing.item.height <= geometry().height
  })
  const revealBox = () => { const key = boxKey(); if (key !== undefined) place.revealUnder(key) }

  source.follow(createMemo(() => {
    const near = new Set<ReviewFile>()
    if (newestAttempt(reading())) return near
    for (const { item } of visible()) {
      const view = column.view(pathOf(item.key))
      if (view?.open()) near.add(view.file)
    }
    return near
  }))

  let bookmark: ReturnType<typeof place.bookmark>
  createEffect(on(reading, next => {
    if (isReading(next) && next.kind === "ready") {
      bookmark = next.current ? place.bookmark() : undefined
      if (!bookmark) place.reset()
      marked.clear()
      setSelecting(false)
      place.setAnchor(undefined)
    }
  }))
  createEffect(on(hydrated, values => {
    if (!bookmark || newestAttempt(reading())) return
    const file = values.find(value => `${value.path}\0` === bookmark?.section)
    if (file?.held) return
    if (file && !file.missing && !file.error && file.patch === undefined && column.view(file.path)?.open()) {
      place.holdCursor(headerKey(file.path), bookmark.at)
      return
    }
    place.restore(bookmark)
    bookmark = undefined
  }))
  void client.open(host.sessionId)
  createEffect(on(host.view, view => { if (view !== undefined) client.receive(view) }))
  createEffect(on(host.atRest, (atRest, previous) => {
    if (atRest && previous === false) void client.refresh()
  }))
  onCleanup(() => client.close())

  const hasReview = () => (state()?.view?.checkpoint ?? opened().checkpoint) != null
  const refresh = (scope?: ReviewScope) => {
    if (busy() || sheet() || target()) return
    if (scope === "since" && !hasReview()) { say("Finish a review first"); return }
    setNotice(undefined)
    list.focus(false)
    void client.refresh(scope)
  }
  const mutate = async (run: () => Promise<ReviewResult<ReviewViewState>>) => {
    if (busy()) return undefined
    setBusy(true)
    const answer = await run()
    setBusy(false)
    if (!answer.ok) say(answer.error)
    return answer.ok ? answer.value : undefined
  }
  const finishable = createMemo(() => opened().files.filter(file => {
    const shown = source.patch(file)
    return shown?.version === file.version && shown.answer.ok && !shown.answer.value.cut
  }))
  const finish = async () => {
    if (newestAttempt(reading()) || target() || sheet()) return
    const versions = finishable().map(({ repositoryId, id, version }) => ({ repositoryId, fileId: id, version }))
    if (!versions.length) { say("Open a complete file before finishing"); return }
    if (await mutate(() => client.finish(versions))) refresh("since")
  }

  // Files

  const goToFile = (path: string) => {
    setPicked(path)
    place.holdCursor(headerKey(path), 0)
  }
  /** Puts the cursor on the header of a file, which stays at its place on screen, or at the top when it is pinned there. */
  const holdHeader = (path: string) => {
    const header = column.column().get(headerKey(path))
    if (header) place.holdCursor(header.item.key, Math.max(0, header.row - place.top()))
  }
  /** Folds or opens a file. A file that folds above or under the cursor's file moves no line that the person reads. */
  const toggleFile = (path: string) => {
    const file = column.view(path)
    if (file?.file.missing) return
    const open = file?.open()
    if (!open || currentPath() === path) holdHeader(path)
    column.setOpen(path, !open)
  }
  const toggleViewed = (path = currentPath()) => {
    const view = column.view(path)
    if (!view || view.file.missing) return
    holdHeader(path)
    const wasViewed = view.viewed()
    column.setViewed(path, !wasViewed)
    if (wasViewed) return
    const views = opened().files
    const at = views.findIndex(file => file.path === path)
    const next = [...views.slice(at + 1), ...views.slice(0, at)].find(other => !column.viewedFile(other))
    if (next) goToFile(next.path)
    else say("All files are viewed")
  }
  const openGap = async ({ item, row }: Placed & { readonly item: { readonly gap: GapEntry } }) => {
    const path = pathOf(item.key)
    const shown = diff()
    const file = column.view(path)?.file
    if (!file || file.held) return
    const at = row - place.top()
    if (!column.knowsWhole(path)) {
      const result = await client.patch(file.repositoryId, file.id, true)
      if (diff() !== shown || column.view(path)?.file !== file) return
      if (!result.ok) { say(result.error); return }
      if (result.value.cut) { say("The file is over 1 MB."); return }
      if (!column.learnWhole(path, result.value.text)) { say("This file changed since it was read. Press r to read it again."); return }
    }
    const entries = () => column.view(path)?.entries() ?? []
    const gap = entries().find((entry) => entry.kind === "gap" && entry.from === item.gap.from)
    if (gap?.kind !== "gap") { say("The file ends here"); return }
    column.openGap(path, gap)
    // What is left of the gap keeps the cursor and its place, so that the same key opens more. Else the first new line does.
    const rest = entries().find((entry) => entry.kind === "gap" && entry.from >= gap.from && entry.from <= (gap.to ?? gap.from))
    place.holdCursor(`${path}\0${rest?.key ?? `n${gap.from}`}`, at)
  }
  const nextChange = (by: 1 | -1) => {
    const starts = (item: Item) => {
      if (item.kind !== "line") return false
      const entries = column.view(pathOf(item.key))?.entries() ?? []
      return isChanged(entries[item.index]) && !isChanged(entries[item.index - 1])
    }
    const found = place.following(by, starts)
    if (found) place.goTo(found, { align: "upper" })
    else say(by === 1 ? "This is the last change" : "This is the first change")
  }
  const nextFile = (by: 1 | -1) => {
    if (single()) {
      const all = opened().files
      const next = all[all.findIndex(file => file.path === currentPath()) + by]
      if (next) goToFile(next.path)
      return
    }
    const found = place.following(by, (item) => item.kind === "file")
    if (found) goToFile(pathOf(found.item.key))
    else say(by === 1 ? "This is the last file" : "This is the first file")
  }
  const nextComment = (by: 1 | -1) => {
    const isComment = (item: Item) => item.kind === "comment"
    // A comment in a folded file counts too, so its file opens.
    const views = column.views()
    const at = views.findIndex(({ file }) => file.path === currentPath())
    const reach = by === 1 ? views.slice(Math.max(0, at)) : views.slice(0, at + 1).toReversed()
    for (const view of reach) {
      if (view.comments().length > 0) column.setOpen(view.file.path, true)
      const found = place.following(by, (item) => isComment(item) && pathOf(item.key) === view.file.path)
      if (found) { place.goTo(found, { align: "upper" }); return }
    }
    say(by === 1 ? "There is no comment after this" : "There is no comment before this")
  }

  // Comments

  const overLimit = () => text().trim().length > COMMENT_LIMIT
  const stopWriting = () => { setEditing(undefined); setText(""); input = undefined }
  const write = (next: Target, saved: string) => {
    if (busy()) return
    batch(() => {
      marked.clear()
      setSelecting(false)
      setText(unsaved.get(targetKey(next)) ?? saved)
      setEditing(next)
    })
    revealBox()
  }
  const editComment = (comment: ReviewComment) => {
    place.goTo(column.column().get(`${comment.anchor.path}\0${comment.id}`))
    const file = column.view(comment.anchor.path)?.file
    const original = state()?.view?.comments.find(saved => saved.id === comment.id)
    if (!file || !original || comment.sent) return
    write({ id: comment.id, requestId: comment.id, anchor: comment.anchor, revision: comment.revision,
      repositoryId: comment.repositoryId, rawPath: original.anchor.path }, comment.body)
  }
  /** Comments on the span, on the lines of the marked code, or on the cursor's line. */
  const comment = () => {
    const code = marked.marked()
    if (code) {
      const last = column.column().get(code.last.key)?.item
      if (last?.kind === "line") {
        place.goTo(column.column().get(code.last.key))
        if (code.first.key !== code.last.key) place.extend(-1, code.first.row)
      }
    }
    const item = place.cursor()?.item
    if (item?.kind === "comment") { editComment(item.comment); return }
    const lines = place.spanLines()
    const found = place.span()
    const first = lines[0]?.entry.row
    const end = lines.at(-1)?.entry.row
    const line = found && first?.[found.side]
    const endLine = found && end?.[found.side]
    if (!found || line === undefined || endLine === undefined) { say("Put the cursor on a line to comment"); return }
    // The box opens under the last line of the span, so the cursor goes there with it.
    if (found.extended) place.select(found.first.item.key, found.last.item.key, found.side)
    const file = column.view(currentPath())?.file
    if (!file || file.held || file.missing || newestAttempt(reading())) return
    const limited = lines.slice(0, QUOTE_LINES_MAX)
    const last = limited.at(-1)
    const lastLine = last?.entry.row[found.side]
    if (!last || lastLine === undefined) return
    if (limited.length < lines.length) {
      say(`Comment limited to the first ${QUOTE_LINES_MAX} lines`)
      place.goTo(column.column().get(last.key))
    }
    write({ id: undefined, requestId: crypto.randomUUID(), revision: 0, repositoryId: file.repositoryId, rawPath: file.rawPath,
      anchor: { path: file.path, side: found.side, line, endLine: lastLine, quote: limited.map(({ entry }) => entry.row.text) } }, "")
  }
  const save = async () => {
    const current = target()
    const body = text().trim()
    const snapshot = frame()?.snapshot
    if (!current || body === "" || overLimit() || !snapshot || busy()) return
    const { anchor, repositoryId, revision, requestId } = current
    const file = column.view(anchor.path)
    if (!file) return
    let answer: ReviewViewState | undefined
    if (current.id === undefined) {
      if (file.file.held) return
      const rows = file.entries().flatMap(entry => entry.kind === "line" ? [entry.row] : [])
      const placed = placeComments(rows, [current])
      const index = placed.at.keys().next().value
      const endLine = index === undefined ? undefined : rows[index]?.[anchor.side]
      if (!endLine) { say("Outdated. Select the lines again before saving."); return }
      answer = await mutate(() => client.comment({ kind: "add", snapshot, id: requestId, repositoryId, fileId: file.file.id,
        side: anchor.side, line: endLine - anchor.quote.length + 1, endLine, body }))
    } else answer = await mutate(() => client.comment({ kind: "edit", id: requestId, revision, body }))
    if (!answer || target()?.requestId !== requestId) return
    unsaved.delete(targetKey(current))
    // Text typed while Save was in flight belongs to the same draft, not another Add.
    const saved = answer.comments.find(item => item.id === requestId)
    if (saved && saved.body !== text().trim()) {
      setEditing({ ...current, id: requestId, revision: saved.revision })
      return
    }
    batch(() => { stopWriting(); place.setAnchor(undefined) })
    place.revealUnder(`${anchor.path}\0${requestId}`)
  }
  /** Keeps unsaved text with its quote, never with other code at the same number. */
  const closeBox = () => {
    const current = target()
    if (!current || busy()) return
    if (text().trim() && text().trim() !== comments().find(({ id }) => id === current.id)?.body) {
      unsaved.set(targetKey(current), text())
      say("Your text is kept. Comment on the same lines to go on.")
    } else unsaved.delete(targetKey(current))
    stopWriting()
  }
  const askRemove = (found: ReviewComment | undefined) => {
    if (!found || found.sent) return
    if (deleting !== found.id) {
      deleting = found.id
      say("Press d again to delete this comment")
      return
    }
    deleting = undefined
    const { id, revision } = found
    void mutate(() => client.comment({ kind: "remove", id, revision })).then(ok => {
      if (!ok) return
      unsaved.delete(id)
      say("Deleted")
      if (!drafts().length) setSheet(undefined)
    })
  }
  const resolve = (found: ReviewComment | undefined) => {
    if (!found) return
    const { id, revision, resolved } = found
    void mutate(() => client.comment({ kind: "resolve", id, revision, resolved: !resolved }))
  }

  const chosenDraft = () => { const open = sheet(); return open?.kind === "send" && open.chosen !== undefined ? drafts()[open.chosen] : undefined }
  const openSend = () => {
    if (target()) return
    if (!drafts().length) say("There are no drafts to send")
    else setSheet({ kind: "send", chosen: undefined })
  }
  const send = async () => {
    if (!drafts().length || !await mutate(() => client.send())) return
    setSheet(undefined)
    say("Sent to this session")
  }
  const showDraft = (draft: ReviewComment, edit: boolean) => {
    setSheet(undefined)
    list.focus(false)
    goToFile(draft.anchor.path)
    column.setOpen(draft.anchor.path, true)
    if (edit) editComment(draft)
    else place.goTo(column.column().get(`${draft.anchor.path}\0${draft.id}`), { align: "upper" })
  }
  const moveInSend = (by: 1 | -1) => {
    const open = sheet()
    if (open?.kind !== "send") return
    const at = (open.chosen ?? -1) + by
    setSheet({ kind: "send", chosen: at < 0 ? undefined : Math.min(at, drafts().length - 1) })
  }

  const list = createFileList({
    opened, height: () => geometry().height, currentPath,
    viewed: column.viewedFile, expand: source.expand,
    canFocus: () => { if (!target()) return true; say("Save or close the comment first"); return false },
    openFile: (path) => { list.focus(false); goToFile(path) },
  })

  const attach = (editor: TextareaRenderable) => {
    input = editor
    editor.setText(text())
    editor.gotoBufferEnd()
    // eslint-disable-next-line solid/reactivity -- the editor calls this as an event, which reads the layout of that moment
    editor.onContentChange = () => { setText(editor.plainText); revealBox() }
    createEffect(() => { editor.showCursor = boxInView() })
    createEffect(() => { if (sheet()) editor.blur(); else editor.focus() })
  }
  createEffect(on(geometry, () => { if (target()) revealBox() }, { defer: true }))

  return {
    host, opened, hasReview, busy, finish, finishable, reading, geometry, diff, column, place, marked, list, say, notice, clearNotice: () => { setNotice(undefined) },
    currentPath, drafts, comments, viewedCount, visible, pinned, selecting, setSelecting,
    refresh, goToFile, toggleFile, toggleViewed, openGap, nextChange, nextFile, nextComment,
    target, text, overLimit, comment, editComment, save, closeBox, askRemove, resolve, forgetRemove: () => { deleting = undefined }, attach,
    typeIntoBox: (typed: string) => { input?.insertText(typed) },
    sheet, setSheet, chosenDraft, openSend, send, showDraft, moveInSend,
    outdated,
  }
}

export type ReviewState = ReturnType<typeof createReviewState>
