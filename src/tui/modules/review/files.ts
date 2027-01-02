import { createMemo, createSignal, mapArray, type Accessor } from "solid-js"
import { firstReadWords } from "../../../protocol/runtime/reading.js"
import { parsePatch, type DiffRow, type ParsedPatch } from "../../../protocol/git/diff/patch.js"
import { placeComments, type ReviewAnchor } from "../../../protocol/modules/review/anchors.js"
import { composerBodyGeometry, PROMPT_LEFT_INSET } from "../../components/composer/frame/composer-frame.js"
import { OTHER_WORK_TITLE, type ReviewComment } from "../../../protocol/modules/review/index.js"
import { lineKey, openedLines, patchEntries, wholeEntries, type Entry, type GapEntry } from "./file-rows.js"
import { Column, entryItems, gutterColumns, proseLines, sectionOf, type Item, type Section } from "./layout.js"
import { closedReason, type ReviewFile } from "./source.js"

/** What the person did with one file. */
interface FileState {
  /** The person's own choice. Without one, the file is open unless it is viewed, generated, or large. */
  readonly open?: boolean
  /** A changed version reopens even when the preceding one was folded. */
  readonly viewed?: boolean
  readonly read?: PatchState
}
interface PatchState {
  readonly patch?: string
  /** Every line of the file, once a gap was opened, and the kept lines that show, by their new number. */
  readonly whole?: { readonly rows: readonly DiffRow[]; readonly shown: ReadonlySet<number> }
}

/** The box that is open for a comment, which stands in the diff like the comment that it becomes. */
export interface OpenBox {
  readonly requestId: string
  readonly anchor: ReviewAnchor
  readonly heading: string
}

export interface FileView {
  readonly file: ReviewFile
  readonly open: Accessor<boolean>
  readonly viewed: Accessor<boolean>
  readonly comments: Accessor<readonly ReviewComment[]>
  readonly entries: Accessor<readonly Entry[]>
  readonly section: Accessor<Section>
}

const sectionId = (path: string): string => `${path}\0`
export const headerKey = (path: string): string => `${sectionId(path)}file`
export const pathOf = (key: string): string => key.slice(0, key.indexOf("\0"))

const NO_ENTRIES: readonly Entry[] = []
const sameList = <T>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((value, index) => value === b[index])

interface ColumnInput {
  readonly all: Accessor<readonly ReviewFile[]>
  readonly files: Accessor<readonly ReviewFile[]>
  readonly comments: Accessor<readonly ReviewComment[]>
  readonly outdated: (comment: ReviewComment) => boolean
  readonly box: Accessor<OpenBox | undefined>
  /** The text in the open box, which grows with it. */
  readonly boxText: Accessor<string>
  readonly width: Accessor<number>
}

/** The rail of a comment and the space beside it. */
const BLOCK_INSET = 3
const INPUT_LINES_MAX = 8
/** Most files stay under 10,000 lines, so the code starts in the same column in most diffs. */
const DIGITS_LEAST = 4

/** The files of a review as one column of blocks. Each file counts its own rows again only when it changes. */
export function createFileColumn(input: ColumnInput) {
  const [states, setStates] = createSignal<ReadonlyMap<string, FileState>>(new Map())
  const byName = createMemo(() => new Map(input.all().map(file => [file.path, file])))
  const stateKey = (file: ReviewFile) => JSON.stringify([file.repositoryId, file.id, file.version])
  const update = (path: string, next: FileState) => {
    const file = byName().get(path)
    if (!file) return
    const key = stateKey(file)
    setStates(new Map(states()).set(key, { ...states().get(key), ...next }))
  }
  const viewedFile = (file: ReviewFile) => states().get(stateKey(file))?.viewed === true

  const patches = createMemo(mapArray(input.files, (file) => ({ file, patch: parsePatch(file.patch ?? "") })))
  /** One width for the numbers of all files, so that the code starts in the same column in each. */
  const digits = createMemo(() => patches().reduce((most, { patch }) => {
    const last = patch.rows.findLast((row) => row.kind === "line")
    return last?.kind === "line" ? Math.max(most, String(Math.max(last.old ?? 0, last.new ?? 0)).length) : most
  }, DIGITS_LEAST))
  const codeWidth = createMemo(() => Math.max(1, input.width() - gutterColumns(digits()) - 1))
  const blockWidth = createMemo(() => Math.max(1, codeWidth() - BLOCK_INSET))
  const inputLines = createMemo(() => Math.min(INPUT_LINES_MAX, proseLines(input.boxText(), composerBodyGeometry(blockWidth(), 1).width - PROMPT_LEFT_INSET).length))

  const createFile = ({ file, patch }: { readonly file: ReviewFile; readonly patch: ParsedPatch }): FileView & { readonly read: Accessor<PatchState | undefined>; readonly rows: readonly DiffRow[] } => {
    const id = sectionId(file.path)
    const state = createMemo(() => states().get(stateKey(file)))
    const read = createMemo(() => { const found = state()?.read; return found?.patch === file.patch ? found : undefined })
    const viewed = () => state()?.viewed === true
    const open = createMemo(() => input.box()?.anchor.path === file.path || (state()?.open ?? (!viewed() && closedReason(file) === undefined)))
    const sections = new Map(patch.rows.flatMap((row) => row.kind === "hunk" ? [[row.newStart, row.section] as const] : []))
    const ends = file.status !== "added" && file.status !== "deleted" && !file.cut
    const entries = createMemo((): readonly Entry[] => {
      if (!open()) return NO_ENTRIES
      const whole = read()?.whole
      return whole ? wholeEntries(whole.rows, (line) => whole.shown.has(line), (line) => sections.get(line) ?? "") : patchEntries(patch.rows, ends)
    })
    const comments = createMemo(() => input.comments().filter(({ anchor }) => anchor.path === file.path), [], { equals: sameList })
    const box = createMemo(() => { const found = input.box(); return found?.anchor.path === file.path ? found : undefined })

    const quoteLines = ({ anchor }: ReviewComment | OpenBox) => proseLines(anchor.quote.map(line => `> ${line}`).join("\n"), blockWidth())
    const block = (shown: ReviewComment | OpenBox, detached: boolean): Item => {
      if (!("body" in shown)) return {
        kind: "editor", key: id + (shown.requestId), inputLines: inputLines(),
        heading: detached ? `Outdated · ${shown.heading}` : shown.heading,
        height: composerBodyGeometry(blockWidth(), inputLines()).height + 1,
      }
      const lines = [
        ...(detached ? quoteLines(shown) : []),
        ...(shown.sent ? [] : proseLines(shown.body, blockWidth())),
      ]
      return { kind: "comment", key: id + shown.id, comment: shown, lines, outdated: detached && input.outdated(shown), height: lines.length + 1 }
    }
    const section = createMemo((): Section => {
      const header: Item = { kind: "file", key: headerKey(file.path), height: open() ? 2 : 1 }
      if (!open()) return sectionOf(id, [header])
      const list = entries()
      const editing = box()
      const shown: (ReviewComment | OpenBox)[] = editing ? [...comments().filter(comment => comment.id !== editing.requestId), editing] : [...comments()]
      const { at, outside } = placeComments(shown.length === 0 ? [] : list.map((entry) => entry.kind === "line" ? entry.row : GAP_ROW), shown)
      const notes = noteWords(file, patch.notes, list).map((text, index): Item => ({ kind: "note", key: `${id}note${index}`, text, height: 1 }))
      return sectionOf(id, [
        header,
        ...(file.other ? [{ kind: "note", key: `${id}other`, text: OTHER_WORK_TITLE, height: 1 } as const] : []),
        ...(list.length === 0 ? notes : []),
        ...entryItems(id, list, codeWidth(), (index) => (at.get(index) ?? []).map((comment) => block(comment, false))),
        ...(list.length === 0 ? [] : notes),
        ...outside.flatMap(comment => {
          const pending = file.patch === undefined && !file.error
          const quote = "body" in comment || pending ? [] : quoteLines(comment).map((text, index): Item =>
            ({ kind: "note", key: `${id}quote${index}`, text, height: 1 }))
          return [...quote, block(comment, "body" in comment || !pending)]
        }),
        { kind: "space", key: `${id}space`, height: 2 },
      ])
    })
    return { file, open, viewed, comments, entries, section, read, rows: patch.rows }
  }
  const views = createMemo(mapArray(patches, createFile))
  const byPath = createMemo(() => new Map(views().map((view) => [view.file.path, view])))
  const column = createMemo(() => new Column(views().map(({ section }) => section())))

  const keepRead = (path: string, next: Partial<PatchState>) => {
    const view = byPath().get(path)
    if (view) update(path, { read: { ...view.read(), ...next, patch: view.file.patch } })
  }
  return {
    views, column, digits, codeWidth, blockWidth, viewedFile,
    view: (path: string) => byPath().get(path),
    setOpen: (path: string, open: boolean) => { update(path, { open }) },
    setViewed: (path: string, viewed: boolean) => {
      const file = byPath().get(path)?.file
      if (file) update(path, { viewed, open: viewed ? undefined : true })
    },
    knowsWhole: (path: string) => byPath().get(path)?.read()?.whole !== undefined,
    /** Takes every line of a file, from which its gaps open. False when they are not the lines of the shown patch. */
    learnWhole: (path: string, text: string): boolean => {
      const view = byPath().get(path)
      const { rows } = parsePatch(text)
      const known = new Map(rows.flatMap((row) => row.kind === "line" ? [[lineKey(row), row.text] as const] : []))
      if (!view?.rows.every((row) => row.kind === "hunk" || known.get(lineKey(row)) === row.text)) return false
      const shown = new Set(view.rows.flatMap((row) => row.kind === "line" && row.change === "same" && row.new !== undefined ? [row.new] : []))
      keepRead(path, { whole: { rows, shown } })
      return true
    },
    openGap: (path: string, { from, to, before, after }: GapEntry) => {
      const whole = byPath().get(path)?.read()?.whole
      if (!whole || to === undefined) return
      const shown = new Set(whole.shown)
      for (const [first, last] of openedLines({ from, to, before, after })) for (let line = first; line <= last; line++) shown.add(line)
      keepRead(path, { whole: { rows: whole.rows, shown } })
    },
  }
}

/** Stands for a gap where only lines count. */
const GAP_ROW: DiffRow = { kind: "hunk", oldStart: 0, newStart: 0, section: "" }

/** What a file says beside its lines, such as why it has none. */
function noteWords(file: ReviewFile, notes: ReturnType<typeof parsePatch>["notes"], entries: readonly Entry[]): string[] {
  if (file.missing) return []
  if (file.error) return [`${file.error} Press r to retry.`]
  if (file.patch === undefined) return [firstReadWords("Reading changes")]
  if (file.cut) return ["The rest of this file does not show, because its changes are over 1 MB."]
  if (entries.length > 0) return []
  if (notes.some((note) => note.kind === "binary")) return ["This is a binary file, so it has no lines to show."]
  if (notes.some((note) => note.kind === "renamed" || note.kind === "copied")) return ["Only the path of this file changed."]
  if (notes.some((note) => note.kind === "mode")) return ["Only the mode of this file changed."]
  return ["This file has no changed lines."]
}
