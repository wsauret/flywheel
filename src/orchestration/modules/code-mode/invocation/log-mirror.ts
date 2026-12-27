import { redactSecretEntries, redactSecrets } from "../../../../infra/redact-secrets.js"
import type { CodeModeLimits } from "../limits.js"
import type { RetainedOutput } from "../result-format.js"
import type { OutputState } from "./script-snapshot.js"

/** More than the check of long work shows of it, so that check states its own cut. */
const LATEST_LINE_CHARS = 2_000

/** The end of the last line that a script logged, and when. */
export interface LatestOutput {
  readonly text: string
  readonly atMs: number
}

/** Mirrors the guest's retained console and publishes it with the nested
 *  input previews the host's batch reports, on one trailing timer. It also
 *  keeps the guest's retained `text()` items, which it never publishes. It
 *  is the one holder of a script's output, on whatever Workers the script ran. */
export function createLogMirror(emit: ((text: string) => void) | undefined, limits: CodeModeLimits, restored?: OutputState) {
  const consoleLines: string[] = [...restored?.lines ?? []]
  let dropped = restored?.dropped
  const texts: string[] = [...restored?.texts ?? []]
  let droppedTexts = restored?.droppedTexts
  /** The end of the lines that the guest did not keep, whose last line is the latest one of the script. */
  let droppedTail = restored?.droppedTail
  let loggedAtMs = 0
  let latest: LatestOutput | undefined
  const nestedRows: { readonly consolePosition: number; readonly text: string }[] = [...restored?.nestedRows ?? []]
  let nestedBytes = nestedRows.reduce((total, { text }) => total + Buffer.byteLength(text, "utf8") + 1, 0)
  let omittedNestedRows = restored?.omittedNestedRows ?? 0
  let dirty = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const consoleSnapshot = (): Pick<RetainedOutput, "logs" | "truncated"> => dropped !== undefined
    ? { logs: [...consoleLines, dropped], truncated: true }
    : consoleLines.length > 0 ? { logs: [...consoleLines] } : {}
  const flush = (): void => {
    if (!dirty) return
    dirty = false
    const current = consoleSnapshot()
    // Nested delimiters must never complete a console key or change its cut boundary.
    const redacted = redactSecretEntries(current.logs ?? [], current.truncated ? "prefix" : "complete")
    const newest = droppedTail === undefined ? redacted.at(-1) : redactSecretEntries([...consoleLines, droppedTail], "prefix").at(-1)?.split("\n").at(-1)
    if (newest !== undefined) latest = { text: newest.slice(-LATEST_LINE_CHARS), atMs: loggedAtMs }
    if (!emit) return
    const lines: string[] = []
    let position = 0
    for (const row of nestedRows) {
      // SAFETY: a row records the mirror's append-only line count, so every earlier line exists.
      while (position < row.consolePosition) lines.push(redacted[position++]!)
      lines.push(row.text)
    }
    // SAFETY: the redacted snapshot is a dense array and position is below its length.
    while (position < redacted.length) lines.push(redacted[position++]!)
    // Keep count-only feedback outside cut secret text so every later start is visible.
    const omitted = omittedNestedRows > 0 ? `[${omittedNestedRows} additional nested input previews omitted]` : undefined
    emit([lines.join("\n"), omitted].filter((part) => part !== undefined && part !== "").join("\n"))
  }
  const changed = (): void => {
    dirty = true
    timer ??= setTimeout(() => {
      timer = undefined
      flush()
    }, limits.logFlushIntervalMs)
  }
  return {
    snapshot: (): RetainedOutput => ({
      ...texts.length > 0 || droppedTexts !== undefined ? { texts: droppedTexts === undefined ? [...texts] : [...texts, droppedTexts] } : {},
      ...consoleSnapshot(),
    }),
    /** Everything that the mirror holds, for the build that continues the script. */
    state: (): OutputState => ({
      lines: consoleLines, texts, nestedRows, omittedNestedRows,
      ...(dropped === undefined ? {} : { dropped }), ...(droppedTail === undefined ? {} : { droppedTail }), ...(droppedTexts === undefined ? {} : { droppedTexts }),
    }),
    /** As the last publication redacted it, so a read costs nothing. */
    latest: (): LatestOutput | undefined => latest,
    receiveTexts(lines: readonly string[], marker: string | undefined): void {
      texts.push(...lines)
      droppedTexts = marker ?? droppedTexts
    },
    receive(lines: readonly string[], marker: string | undefined, tail: string | undefined): void {
      consoleLines.push(...lines)
      dropped = marker ?? dropped
      droppedTail = tail ?? droppedTail
      loggedAtMs = Date.now()
      changed()
    },
    publish(line: string): void {
      if (omittedNestedRows > 0) {
        omittedNestedRows++
      } else {
        // Nested rows are complete at this boundary; redact before measuring or retaining.
        const text = redactSecrets(line)
        const bytes = Buffer.byteLength(text, "utf8") + 1
        if (nestedBytes + bytes > limits.maxNestedPreviewBytes) {
          omittedNestedRows++
        } else {
          nestedBytes += bytes
          nestedRows.push({ consolePosition: consoleLines.length, text })
        }
      }
      changed()
    },
    /** Publishes the rest. The bridge detached and the nested batch joined its calls before this, so nothing follows. */
    close(): void {
      clearTimeout(timer)
      flush()
    },
  }
}

export type LogMirror = ReturnType<typeof createLogMirror>
