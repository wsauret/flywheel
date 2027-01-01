import { createMemo } from "solid-js"
import type { ListModalKeyEvent } from "../../components/modal/select/modal-list-keys.js"
import { pathOf } from "./files.js"
import { keyName } from "./keys.js"
import { createPointer } from "./pointer.js"
import { createReviewState, type ReviewHost, type Sheet } from "./state.js"

/** One key with what it does now. The footer draws it and a click runs it. */
export interface Hint { readonly key: string; readonly label: string; readonly run: () => void }

interface KeyTable { readonly [key: string]: () => void }

/** One opened review with its keys and its mouse. */
export function createReviewModel(host: ReviewHost) {
  const review = createReviewState(host)
  const { column, place, marked, list, geometry, target, sheet, setSheet, say, drafts, chosenDraft, moveInSend, currentPath } = review
  const { selecting, setSelecting, refresh, toggleFile, toggleViewed, openGap, nextChange, nextFile, nextComment } = review
  const { comment, editComment, save, closeBox, askRemove, openSend, send, showDraft } = review
  const pointer = createPointer(review)
  let scrollSheet: (by: number) => void = () => undefined

  const copySpan = () => {
    const code = marked.marked() ? marked.text() : place.spanLines().map(({ entry }) => entry.row.text).join("\n")
    if (code) void host.copy(code).then(say)
  }
  const act = () => {
    const found = place.cursor()
    if (!found) return
    if (marked.marked()) { comment(); return }
    if (found.item.kind === "file") toggleFile(pathOf(found.item.key))
    else if (found.item.kind === "gap") void openGap({ item: found.item, row: found.row })
    else comment()
  }
  const startSpan = () => {
    const item = place.cursor()?.item
    if (selecting()) { setSelecting(false); place.setAnchor(undefined) }
    else if (item?.kind === "line") { setSelecting(true); place.setAnchor(item.key) }
    else say("Put the cursor on a line to select")
  }
  const back = () => {
    if (marked.marked()) marked.clear()
    else if (place.place().anchor !== undefined) { setSelecting(false); place.setAnchor(undefined) }
    else host.close()
  }
  const scope = {
    all: () => refresh("all"),
    since: () => refresh("since"),
    finish: () => { void review.finish() },
    refresh: () => refresh(),
  }
  const cursorComment = () => { const item = place.cursor()?.item; return item?.kind === "comment" ? item.comment : undefined }
  const halfPage = () => Math.max(1, Math.floor(geometry().height / 2))
  const wholePage = () => Math.max(1, geometry().height - 2)
  const step = (by: 1 | -1, extend: boolean) => { if (extend || selecting()) place.extend(by); else place.step(by) }

  /** The keys that work in the diff and in the file list. */
  const viewKeys = {
    "1": scope.all, "2": scope.since, F: scope.finish,
    "/": list.startFilter, f: list.cycleStatus, u: list.toggleUnviewed,
    s: openSend, r: scope.refresh, q: host.close, "?": () => { setSheet({ kind: "keys" }) },
  } satisfies KeyTable
  const diffKeys = {
    j: () => step(1, false), down: () => step(1, false), "shift+down": () => step(1, true),
    k: () => step(-1, false), up: () => step(-1, false), "shift+up": () => step(-1, true),
    "ctrl+d": () => place.page(halfPage(), selecting()), "ctrl+u": () => place.page(-halfPage(), selecting()),
    space: () => place.page(wholePage(), selecting()), pagedown: () => place.page(wholePage(), selecting()), pageup: () => place.page(-wholePage(), selecting()),
    g: place.first, home: place.first, G: place.last, end: place.last,
    "]": () => nextChange(1), "[": () => nextChange(-1),
    "}": () => nextFile(1), "alt+down": () => nextFile(1), "{": () => nextFile(-1), "alt+up": () => nextFile(-1),
    m: () => nextComment(1), M: () => nextComment(-1),
    return: act, c: comment, v: startSpan, y: copySpan, x: toggleViewed,
    e: () => { const found = cursorComment(); if (found) editComment(found) },
    d: () => askRemove(cursorComment()), z: () => review.resolve(cursorComment()),
    tab: () => { list.focus(true) },
    escape: back,
  } satisfies KeyTable
  const listKeys = {
    j: () => list.move(1), down: () => list.move(1), k: () => list.move(-1), up: () => list.move(-1),
    space: () => list.page(1), pagedown: () => list.page(1), pageup: () => list.page(-1), "ctrl+d": () => list.page(1), "ctrl+u": () => list.page(-1),
    g: list.first, home: list.first, G: list.last, end: list.last,
    return: () => list.open(),
    tab: () => { list.focus(false) },
    escape: () => { if (!list.back()) list.focus(false) },
  } satisfies KeyTable
  const sendKeys = {
    down: () => moveInSend(1), j: () => moveInSend(1), up: () => moveInSend(-1), k: () => moveInSend(-1),
    return: () => { const draft = chosenDraft(); if (draft) void showDraft(draft, false) },
    e: () => { const draft = chosenDraft(); if (draft) void showDraft(draft, true) },
    d: () => { askRemove(chosenDraft()); if (drafts().length === 0) setSheet(undefined); else if (!chosenDraft()) moveInSend(-1) },
    s: send, escape: () => { setSheet(undefined) },
  } satisfies KeyTable
  /** Runs a key of `table`. Any other key than a second d takes back the question of the first one. */
  const run = (table: KeyTable, name: string): boolean => {
    const action = table[name]
    if (name !== "d") review.forgetRemove()
    if (action) { review.clearNotice(); action() }
    return action !== undefined
  }
  const sheetKey = (open: Sheet, name: string): boolean => {
    if (open.kind === "send" && !chosenDraft() && name === "return") { void send(); return true }
    if (open.kind === "send") { run(sendKeys, name); return true }
    if (name === "escape" || name === "return" || name === "q" || name === "?") setSheet(undefined)
    else if (name === "down" || name === "j") scrollSheet(1)
    else if (name === "up" || name === "k") scrollSheet(-1)
    else if (name === "pagedown" || name === "space") scrollSheet(wholePage() - 4)
    else if (name === "pageup") scrollSheet(4 - wholePage())
    return true
  }
  const key = (event: ListModalKeyEvent) => {
    const name = keyName(event)
    const open = sheet()
    if (open) { if (sheetKey(open, name)) event.preventDefault?.(); return }
    if (target()) {
      review.clearNotice()
      if (name === "escape") { closeBox(); event.preventDefault?.() }
      return
    }
    event.preventDefault?.()
    if (list.focused() && list.filtering()) { list.filterKey(event); return }
    if (!list.focused() && name !== "c" && name !== "return" && name !== "y" && name !== "escape") marked.clear()
    if (run(viewKeys, name)) return
    run(list.focused() ? listKeys : diffKeys, name)
  }

  /** The keys for the thing under the cursor, the most useful first. Each reads the cursor when it runs, so the same keys
   *  on another line are the same hints and draw nothing again. */
  const hints = createMemo((): readonly Hint[] => {
    if (target()) {
      return [{ key: "enter", label: "save", run: save }, { key: "ctrl+j", label: "new line", run: () => { review.typeIntoBox("\n") } }, { key: "esc", label: "close", run: closeBox }]
    }
    const toList: Hint = { key: "tab", label: "files", run: () => { list.focus(true) } }
    const viewed: Hint = { key: "x", label: column.view(currentPath())?.viewed() ? "not viewed" : "viewed", run: toggleViewed }
    const file: Hint = { key: "}", label: "next file", run: () => nextFile(1) }
    const change: Hint = { key: "]", label: "next change", run: () => nextChange(1) }
    if (list.focused()) {
      if (list.filtering()) return [{ key: "enter", label: "done", run: () => list.filterKey({ name: "return" }) }, { key: "esc", label: "clear", run: () => list.filterKey({ name: "escape" }) }]
      return [
        { key: "enter", label: "open", run: () => list.open() },
        { key: "/", label: "filter", run: list.startFilter },
        { key: "f", label: "status", run: list.cycleStatus },
        { key: "u", label: "unviewed", run: list.toggleUnviewed },
        { key: "tab", label: "diff", run: () => { list.focus(false) } },
      ]
    }
    const item = place.cursor()?.item
    if (marked.marked()) return [{ key: "c", label: "comment on this code", run: comment }, { key: "y", label: "copy", run: copySpan }, { key: "esc", label: "clear", run: back }]
    if (item?.kind === "file" && column.view(currentPath())?.file.missing) return [{ key: "m", label: "next comment", run: () => nextComment(1) }, toList]
    if (item?.kind === "file") return [{ key: "enter", label: column.view(pathOf(item.key))?.open() ? "fold" : "open", run: act }, viewed, file, toList]
    if (item?.kind === "gap") return [{ key: "enter", label: "open hidden lines", run: act }, change, file, viewed, toList]
    if (item?.kind === "comment") return [
      ...(item.comment.sent ? [] : [{ key: "enter", label: "edit", run: act }, { key: "dd", label: "delete", run: () => askRemove(cursorComment()) }]),
      { key: "z", label: item.comment.resolved ? "reopen" : "resolve", run: () => review.resolve(cursorComment()) }, change, file, toList,
    ]
    if (place.place().anchor !== undefined) return [{ key: "enter", label: "comment", run: act }, { key: "y", label: "copy", run: copySpan }, { key: "esc", label: "clear", run: back }]
    if (item?.kind === "line") return [{ key: "enter", label: "comment", run: act }, { key: "v", label: "select", run: startSpan }, change, file, viewed, toList]
    return [toList]
  }, undefined, { equals: (a, b) => a.length === b.length && a.every(({ key: name, label }, index) => name === b[index]?.key && label === b[index]?.label) })

  return {
    ...pointer,
    opened: review.opened, reading: review.reading, geometry, close: host.close,
    views: column.views, view: column.view, column: column.column, digits: column.digits, codeWidth: column.codeWidth, blockWidth: column.blockWidth,
    visible: review.visible, pinned: review.pinned, top: place.top, cursorKey: place.cursorKey, currentPath, viewedCount: review.viewedCount,
    selecting: () => place.place().anchor !== undefined, inSpan: place.inSpan, markedPart: marked.partOf,
    comments: review.comments, drafts, outdated: review.outdated,
    target, text: review.text, overLimit: review.overLimit, attach: review.attach, save,
    list, scope, hasReview: review.hasReview, busy: review.busy, finishable: review.finishable, viewed: column.viewedFile,
    sheet, send, openSend, showDraft,
    closeSheet: () => { setSheet(undefined) }, showKeys: () => { setSheet({ kind: "keys" }) },
    attachSheetScroll: (scroll: (by: number) => void) => { scrollSheet = scroll },
    key, hints, notice: review.notice,
    paste: (pasted: string) => {
      if (sheet()) return
      if (target()) review.typeIntoBox(pasted)
      else list.paste(pasted)
    },
  }
}

export type ReviewModel = ReturnType<typeof createReviewModel>
