import { effectiveSessionShortTitle, fitSessionTabTitle, SHORT_TITLE_MAX_CHARS } from "../../../protocol/runtime/app-service-types.js"

/** The longest title that fits one line of the terminal's session list: its 61 columns, less 6 for the margins and the mark, and 9 for the unread dot and a date. */
export const TITLE_MAX_CHARS = 46
const FORK_SHORT_PREFIX = "Fork: "

export interface SessionTitles {
  full: string
  short: string
}

/** Derives fork labels without model work or collision-dependent state. */
export function forkSessionTitles(source: { label: string; shortLabel?: string }): SessionTitles {
  const sourceShort = source.shortLabel ?? source.label
  const room = SHORT_TITLE_MAX_CHARS - FORK_SHORT_PREFIX.length
  const candidate = `${FORK_SHORT_PREFIX}${fitSessionTabTitle(sourceShort.trim().replace(/\s+/g, " "), room)}`.trimEnd()
  return {
    full: `Fork of ${source.label}`,
    short: candidate === sourceShort ? "Fork: branch" : candidate,
  }
}

function quickTitle(words: string[], wordLimit: number, charLimit: number): string {
  const quick = words.slice(0, wordLimit).join(" ")
  return quick.length > charLimit ? quick.slice(0, charLimit) : quick
}

export function titleCaseWords(value: string): string {
  return value.replace(/\S+/gu, (word) =>
    word.replace(/\p{L}/u, (firstLetter) => firstLetter.toLocaleUpperCase()))
}

/** Synchronous, deterministic title derived from the message: first 10 words
 *  for the full label, up to 2 whole words for the short label. */
export function quickTitleFromMessage(message: string): SessionTitles {
  const words = message.trim().split(/\s+/)
  return {
    full: quickTitle(words, 10, TITLE_MAX_CHARS),
    short: effectiveSessionShortTitle(titleCaseWords(words.slice(0, 2).join(" "))),
  }
}
