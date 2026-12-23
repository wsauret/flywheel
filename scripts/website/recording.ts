/** Turns captures of a terminal into the data that the home page draws. */
import type { Recording } from "../../website/src/scripts/terminal.js"

/** One screen of a terminal: its text with SGR styles, at a time in milliseconds. */
export interface Frame {
  readonly t: number
  readonly pane: string
}

interface Style {
  readonly color?: string
  readonly background?: string
  readonly bold?: boolean
  readonly dim?: boolean
  readonly italic?: boolean
  readonly underline?: boolean
  readonly inverse?: boolean
  readonly strike?: boolean
}

interface Run {
  readonly style: Style
  readonly text: string
}

const FLAGS: ReadonlyMap<number, Style> = new Map<number, Style>([
  [0, { color: undefined, background: undefined, bold: false, dim: false, italic: false, underline: false, inverse: false, strike: false }],
  [1, { bold: true }], [2, { dim: true }], [3, { italic: true }], [4, { underline: true }], [7, { inverse: true }], [9, { strike: true }],
  [22, { bold: false, dim: false }], [23, { italic: false }], [24, { underline: false }], [27, { inverse: false }], [29, { strike: false }],
  [39, { color: undefined }], [49, { background: undefined }],
])

/** Applies one SGR sequence. It fails on a code that the page cannot draw, so a picture is never silently wrong. */
function restyle(style: Style, codes: readonly number[]): Style {
  const next: Style = { ...style }
  for (let at = 0; at < codes.length; at++) {
    const code = codes[at] ?? 0
    const flag = FLAGS.get(code)
    if (flag !== undefined) Object.assign(next, flag)
    else if ((code === 38 || code === 48) && codes[at + 1] === 2) {
      const color = `#${codes.slice(at + 2, at + 5).map((part) => part.toString(16).padStart(2, "0")).join("")}`
      Object.assign(next, code === 38 ? { color } : { background: color })
      at += 4
    } else throw new Error(`the page cannot draw SGR ${codes.join(";")}`)
  }
  return next
}

// oxlint-disable-next-line no-control-regex -- boundary: a terminal capture carries its styles as escape sequences
const SGR = /\u001b\[([\d;]*)m/g

/** tmux carries the style across the ends of lines. */
function parsePane(pane: string): Run[][] {
  let style: Style = {}
  return pane.replace(/\n$/, "").split("\n").map((line) => line.split(SGR).flatMap((part, index) => {
    // The pattern captures the codes, so they stand between two texts.
    if (index % 2 === 1) {
      style = restyle(style, part.split(";").map(Number))
      return []
    }
    if (part.includes("\u001b")) throw new Error(`the page cannot draw the escape in ${JSON.stringify(part)}`)
    return part === "" ? [] : [{ style, text: part }]
  }))
}

export function plainText(pane: string): string {
  return pane.replaceAll(SGR, "")
}

/** The part of a screen that a picture shows. */
export interface Crop {
  /** Only the inside of the dialog with this heading. */
  readonly dialog?: string
  /** The first row that has this text. */
  readonly from?: string
  /** The first later row that has this text is the first one that is left out. */
  readonly before?: string
  /** Columns that are left out at each side of a screen whose own margins are wide or unequal. */
  readonly sides?: { readonly left: number; readonly right: number }
}

const PADDING = 1

/** The inside of a bordered dialog, in cells, without the outer one of its two columns of padding. */
function dialogArea(rows: readonly string[], heading: string) {
  const at = rows.findIndex((row) => row.includes(`│  ${heading}`))
  const row = rows[at]
  if (row === undefined) throw new Error(`no dialog has the heading ${heading}\n${rows.join("\n")}`)
  const cell = (text: string, end: number) => Bun.stringWidth(text.slice(0, end))
  const left = cell(row, row.indexOf(`│  ${heading}`))
  const cornerAt = (text: string, corner: string) => [...text.matchAll(new RegExp(corner, "g"))].map(({ index }) => cell(text, index))
  const top = rows.findLastIndex((text, index) => index < at && cornerAt(text, "╭").includes(left))
  const bottom = rows.findIndex((text, index) => index > at && cornerAt(text, "╰").includes(left))
  const right = cornerAt(rows[top] ?? "", "╮").find((column) => column > left)
  if (top < 0 || bottom < 0 || right === undefined) throw new Error(`the dialog ${heading} has no complete border\n${rows.join("\n")}`)
  return { top: top + 1, bottom, left: left + 1 + PADDING, right }
}

function cutColumns(runs: readonly Run[], left: number, right: number): Run[] {
  let column = 0
  return runs.flatMap(({ style, text }) => {
    let kept = ""
    for (const character of text) {
      if (column >= left && column < right) kept += character
      column += Bun.stringWidth(character)
    }
    return kept === "" ? [] : [{ style, text: kept }]
  })
}

const isBlank = (runs: readonly Run[]) => runs.every(({ text }) => text.trim() === "")

/** The styled rows of one capture, or of a part of it without the empty rows around it. */
export function captureLines(pane: string, crop: Crop = {}): Run[][] {
  const text = plainText(pane).replace(/\n$/, "").split("\n")
  const area = crop.dialog === undefined
    ? { top: 0, bottom: text.length, left: 0, right: Math.max(...text.map((row) => Bun.stringWidth(row))) }
    : dialogArea(text, crop.dialog)
  const find = (wanted: string, after: number) => {
    const row = text.findIndex((line, index) => index >= after && line.includes(wanted))
    if (row < 0) throw new Error(`the screen has no row with ${wanted}\n${text.join("\n")}`)
    return row
  }
  const first = crop.from === undefined ? area.top : find(crop.from, area.top)
  const end = crop.before === undefined ? area.bottom : find(crop.before, first + 1)
  const { left, right } = crop.sides ?? { left: 0, right: 0 }
  const cut = parsePane(pane).slice(first, end).map((runs) => cutColumns(runs, area.left + left, area.right - right))
  if (first === 0 && end === text.length) return cut
  return cut.slice(cut.findIndex((runs) => !isBlank(runs)), cut.findLastIndex((runs) => !isBlank(runs)) + 1)
}

function mostCommon(colors: Iterable<readonly [color: string | undefined, cells: number]>): string | undefined {
  const total = new Map<string, number>()
  for (const [color, cells] of colors) {
    if (color !== undefined) total.set(color, (total.get(color) ?? 0) + cells)
  }
  return [...total].toSorted((a, b) => b[1] - a[1])[0]?.[0]
}

/** The color behind the most cells. */
export function groundOf(rows: readonly (readonly Run[])[]): string | undefined {
  return mostCommon(rows.flat().map(({ style, text }) => [style.background, text.length]))
}

/** The color of the most text. It stands for the terminal's own text color, which a capture does not name. */
function inkOf(rows: readonly (readonly Run[])[]): string | undefined {
  return mostCommon(rows.flat().map(({ style, text }) => [style.color, text.trim().length]))
}

function css(cell: Style, ground: string): string {
  if (cell.inverse && cell.color === undefined) throw new Error("the page cannot draw an inverse cell without a color")
  const style = cell.inverse ? { ...cell, color: cell.background ?? ground, background: cell.color } : cell
  const lines = [style.underline && "underline", style.strike && "line-through"].filter(Boolean).join(" ")
  return [
    style.color && `color:${style.color}`,
    style.background && style.background !== ground && `background:${style.background}`,
    style.bold && "font-weight:700", style.dim && "opacity:.6", style.italic && "font-style:italic",
    lines && `text-decoration:${lines}`,
  ].filter(Boolean).join(";")
}

/** Page data of one or more captures. `still` picks the frame that stands for them all, which is otherwise the last. */
export function toRecording(frames: readonly Frame[], options: { crop?: Crop; still?: RegExp } = {}): Recording {
  const styles = new Map<string, number>()
  const lines = new Map<string, number>()
  const intern = (table: Map<string, number>, key: string) => {
    const known = table.get(key)
    if (known !== undefined) return known
    table.set(key, table.size)
    return table.size - 1
  }
  const screens = frames.map(({ pane }) => captureLines(pane, options.crop))
  const ground = groundOf(screens.flat()) ?? "#000000"
  const ink = inkOf(screens.flat())
  const inked = ({ style, text }: Run): Style => style.color === undefined && !style.inverse && text.trim() !== "" ? { ...style, color: ink } : style
  let previous: number[] = []
  const changed = screens.map((rows, index): Recording["frames"][number] => {
    const now = rows.map((runs) => intern(lines, JSON.stringify(runs.map((run) => [intern(styles, css(inked(run), ground)), run.text]))))
    const changes = now.flatMap((line, row) => line === previous[row] ? [] : [row, line])
    previous = now
    return [frames[index]?.t ?? 0, changes]
  })
  const { still } = options
  const chosen = still === undefined ? frames.length - 1 : frames.findLastIndex(({ pane }) => still.test(plainText(pane)))
  if (chosen < 0) throw new Error(`no frame matches the still ${still}`)
  return {
    columns: Math.max(...screens.flat().map((runs) => Bun.stringWidth(runs.map(({ text }) => text).join("")))),
    background: ground,
    duration: frames.at(-1)?.t ?? 0,
    still: chosen,
    styles: [...styles.keys()],
    lines: [...lines.keys()].map((line): Recording["lines"][number] => JSON.parse(line)),
    frames: changed,
  }
}

/** A part of a clip: from the end of the one before it until a screen first matches, in so many seconds. */
export interface Beat {
  readonly until: RegExp
  readonly seconds: number
}

const SHORTEST_FRAME_MS = 100
/** How much of a wait counts as time in which something happens. */
const WAIT_MS = 1_500

/** What a screen says apart from its counters and spinners, which move while nothing happens. */
function content(pane: string): string {
  return plainText(pane).replaceAll(/[⠀-⣿]/g, "~").replaceAll(/(?:\d[\d.]*[a-z%]*\s?)+/g, "#").replaceAll(/\s+/g, " ")
}

/** For each frame, the time until it in which something happened: every wait counts for at most `WAIT_MS`. */
function eventfulTimes(frames: readonly Frame[]): number[] {
  let eventful = 0
  let before: string | undefined
  let quietSince = 0
  return frames.map(({ t, pane }, index) => {
    const from = frames[index - 1]?.t ?? t
    if (index > 0) eventful += Math.max(0, Math.min(t, quietSince + WAIT_MS) - from)
    const now = content(pane)
    if (now !== before) quietSince = t
    before = now
    return eventful
  })
}

/** Frames of a clip in their new times. A screen that would pass too fast to see gives its time to the next one. */
class Cut {
  readonly frames: Frame[] = []

  add(t: number, pane: string): void {
    const last = this.frames.at(-1)
    if (last?.pane === pane) return
    const passing = last !== undefined && t - last.t < SHORTEST_FRAME_MS
    if (passing) this.frames.pop()
    this.frames.push({ t: passing ? last.t : t, pane })
  }
}

function endOfBeat(frames: readonly Frame[], start: number, until: RegExp): number {
  const end = frames.findIndex(({ pane }, index) => index > start && until.test(plainText(pane)))
  if (end < 0) throw new Error(`the recording never shows ${until} after ${frames[start]?.t ?? 0} ms`)
  return end
}

/** Plays a long recording in the time of its beats. Inside a beat, waits shrink and the rest keeps its pace, so that
 *  the changes of the screen share the seconds of the beat. */
export function fastForward(frames: readonly Frame[], beats: readonly Beat[]): Frame[] {
  const cut = new Cut()
  let start = 0
  let clock = 0
  for (const { until, seconds } of beats) {
    const end = endOfBeat(frames, start, until)
    const part = frames.slice(start, end + 1)
    const times = eventfulTimes(part)
    const pace = seconds * 1_000 / Math.max(times.at(-1) ?? 0, 1)
    // The screen that ends the beat belongs to the next one, which starts at its time.
    for (const [index, { pane }] of part.slice(0, -1).entries()) cut.add(Math.round(clock + (times[index] ?? 0) * pace), pane)
    clock += seconds * 1_000
    start = end
  }
  cut.add(clock, frames[start]?.pane ?? "")
  return cut.frames
}
