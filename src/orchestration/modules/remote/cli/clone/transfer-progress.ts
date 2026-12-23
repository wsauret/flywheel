import { formatStorageBytes } from "../../../../../protocol/store-reclaim.js"

/** Where the progress of an upload shows. */
export interface ProgressTerminal {
  readonly print: (line: string) => void
  /** Redraws the one status line in place, and with an empty text clears it.
   *  Absent without a terminal, which gets a plain line now and then. */
  readonly status?: (text: string) => void
  readonly now?: () => number
}

const BAR_CELLS = 20
/** The speed covers what arrived in this window, so it follows the link. */
const SPEED_WINDOW_MS = 20_000
const PLAIN_EVERY_MS = 30_000

/** Follows an upload by what the machine confirmed. Sizes are of the content,
 *  before compression. `resumed` bytes were there when this run began, so
 *  they count as done but not as speed. */
export function transferProgress(terminal: ProgressTerminal, total: number, resumed: number) {
  const now = terminal.now ?? Date.now
  const samples: { at: number; done: number }[] = [{ at: now(), done: resumed }]
  let printedAt = Number.NEGATIVE_INFINITY
  let printedSection = ""
  return {
    received(section: string, done: number): void {
      const at = now()
      samples.push({ at, done })
      while (samples.length > 2 && at - (samples[1]?.at ?? at) > SPEED_WINDOW_MS) samples.shift()
      const first = samples[0]
      const seconds = first === undefined ? 0 : (at - first.at) / 1000
      const speed = first === undefined || seconds < 1 ? 0 : (done - first.done) / seconds
      const share = total === 0 ? 1 : done / total
      const filled = Math.floor(share * BAR_CELLS)
      const facts = [
        `${Math.floor(share * 100)}%`,
        `${formatStorageBytes(done)} of ${formatStorageBytes(total)}`,
        ...(speed > 0 ? [`${formatStorageBytes(speed)}/s`, timeLeft((total - done) / speed)] : []),
      ]
      if (terminal.status) {
        terminal.status(`${section}  [${"#".repeat(filled)}${"-".repeat(BAR_CELLS - filled)}]  ${facts.join("  ")}`)
      } else if (at - printedAt >= PLAIN_EVERY_MS || section !== printedSection || done === total) {
        printedAt = at
        printedSection = section
        terminal.print(`${section}: ${facts.join(", ")}`)
      }
    },
    end(): void { terminal.status?.("") },
  }
}

function timeLeft(seconds: number): string {
  if (seconds < 60) return "under 1 min left"
  const minutes = Math.ceil(seconds / 60)
  return minutes < 60 ? `${minutes} min left` : `${Math.floor(minutes / 60)} h ${minutes % 60} min left`
}
