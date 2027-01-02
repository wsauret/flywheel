import type { FrontendOutputBlock } from "../../runtime/app-service-types.js"
import { blockEntryKeys, blockIdentity } from "../../transcript/block-identity.js"
import type { CatchUpContent, CatchUpLine, CatchUpView } from "./index.js"

/** The words of the box, which every client shows. */
export const CATCH_UP_COPY = { writing: "Writing a summary…", dismiss: "Dismiss", label: "What happened while you were away" } as const

const DAY_MS = 86_400_000
const two = (value: number): string => String(value).padStart(2, "0")

/** Since when a catch-up tells, in the person's local time: "Since yesterday, 18:53". */
export function catchUpSince(since: number, now: number): string {
  const at = new Date(since)
  const today = new Date(now)
  const time = `${two(at.getHours())}:${two(at.getMinutes())}`
  // Local midnights can be 23 or 25 hours apart.
  const days = Math.round((new Date(today).setHours(0, 0, 0, 0) - new Date(at).setHours(0, 0, 0, 0)) / DAY_MS)
  if (days <= 0) return `Since ${time}`
  if (days === 1) return `Since yesterday, ${time}`
  const day = days < 7
    ? at.toLocaleDateString("en", { weekday: "long" })
    : at.toLocaleDateString("en", { day: "numeric", month: "short", ...(at.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }) })
  return `Since ${day}, ${time}`
}

/** The groups that show, in order. */
export function catchUpGroups({ needsYou, done, open }: CatchUpContent): readonly { readonly label: string; readonly lines: readonly CatchUpLine[] }[] {
  return [{ label: "Needs you", lines: needsYou }, { label: "Done", lines: done }, { label: "Still open", lines: open }].filter(({ lines }) => lines.length > 0)
}

/** The control that shows the rest of a catch-up whose text came late, or undefined when there is no rest. */
export function catchUpMore(content: CatchUpContent): string | undefined {
  const count = catchUpGroups(content).reduce((sum, { lines }) => sum + lines.length, 0)
  return count === 0 ? undefined : `Show ${count} ${count === 1 ? "detail" : "details"}`
}

/** What the box shows: the quiet line, the headline with its control, or everything. */
export type CatchUpStage = "writing" | "headline" | "whole"

/** Holds, for one client, which catch-ups it showed while they were written. Their text fills the held room and shows
 *  only the headline until the person asks for the rest, so no row moves (PI-INTERACTION-335). A catch-up that was
 *  ready before this client saw it shows whole. */
export function createCatchUpStages() {
  const late = new Set<string>()
  return {
    stage({ id, content }: CatchUpView): CatchUpStage {
      if (content === undefined) {
        late.add(id)
        return "writing"
      }
      return late.has(id) ? "headline" : "whole"
    },
    /** The person asked for the rest of `id`. */
    open(id: string): void { late.delete(id) },
  }
}

/** The index in `blocks` of the block that the box stands below, -1 for above the first one, or undefined when its
 *  place is not in this window. A window without the anchor puts the box at the nearest later row. */
export function catchUpPlace({ anchor }: Pick<CatchUpView, "anchor">, blocks: readonly FrontendOutputBlock[], atTail: boolean): number | undefined {
  if (blocks.length === 0) return undefined
  const named = blocks.findLastIndex((block) => blockEntryKeys(blockIdentity(block)).includes(anchor.entryId))
  if (named !== -1) return named
  const later = blocks.findIndex(({ timestamp }) => timestamp > anchor.at)
  if (later !== -1) return later - 1
  return atTail ? blocks.length - 1 : undefined
}
