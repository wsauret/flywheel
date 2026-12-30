import { type Accessor, createEffect, createMemo, createSignal, on, onCleanup, Show, untrack } from "solid-js"
import { blockIdentity } from "../../../../../src/protocol/transcript/block-identity.js"
import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"
import { rowHolding, type TranscriptViewRow } from "../../../client/session/residents/tool-runs.js"
import { useClient } from "../../client-context.js"
import { type BlockDisclosure, personTextKey, revealBlock } from "./block-disclosure.js"
import { createBlockLanding } from "../transcript-scroll.js"
import { useFindTarget, type Target } from "../reading/find-target.js"

/** The worker's source includes Markdown delimiters and fields that can be
 * absent from a row. Paint only an unambiguous rendered range. Otherwise
 * the row displays the worker's exact source excerpt instead. */
function renderedMatch(row: HTMLElement, source: Target["context"]) {
  if (!CSS.highlights) return
  const text = row.textContent ?? ""
  const { before, match, after, offset } = source
  const context = before + match + after
  const start = text.indexOf(context)
  let at: number
  if (start >= 0 && start === text.lastIndexOf(context)) at = start + before.length
  else if (text.startsWith(context, offset - before.length)) at = offset
  else {
    at = text.indexOf(match)
    if (at < 0 || at !== text.lastIndexOf(match)) return
  }
  const range = row.ownerDocument.createRange()
  const walker = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT)
  let skipped = 0
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const end = skipped + (node.nodeValue?.length ?? 0)
    if (skipped <= at && at < end) range.setStart(node, at - skipped)
    if (end >= at + match.length) {
      range.setEnd(node, at + match.length - skipped)
      const rect = range.getClientRects()[0]
      const bounds = row.getBoundingClientRect()
      if (rect && rect.left >= bounds.left && rect.right <= bounds.right) return { range, rect }
      return
    }
    skipped = end
  }
}

/** The heights that Find and the composer cover in the transcript view. */
function coveredHeights(scroller: HTMLElement) {
  const style = getComputedStyle(scroller)
  return {
    top: Number(style.scrollPaddingTop.replace("px", "")),
    bottom: Number(style.scrollPaddingBottom.replace("px", "")),
  }
}

/** A move opens only the enclosing disclosures. A page or disclosure can
 * paint after openAround resolves; the reader retries on its DOM mutation. */
export function createFindLanding(deps: {
  readonly sessionId: Accessor<string>
  readonly rows: Accessor<readonly TranscriptViewRow[]>
  readonly blocks: Accessor<readonly FrontendOutputBlock[]>
  readonly scroller: Accessor<HTMLElement | undefined>
  readonly disclosure: BlockDisclosure
  readonly onLand: () => void
  readonly rememberReaderAnchor: () => void
  /** Whether a short block lands at the top, because what follows belongs to it. */
  readonly fromStart: (blockId: string) => boolean
}) {
  const client = useClient()
  const selection = useFindTarget()
  const selected = createMemo(() => {
    const hit = selection?.[0]()
    return hit?.sessionId === deps.sessionId() && hit.blockId === client.markedBlock() ? hit : undefined
  })
  const markedRow = createMemo(() => {
    const id = client.markedBlock()
    return id === undefined ? undefined : rowHolding(deps.rows(), id)
  })
  const [excerpt, setExcerpt] = createSignal<Target>()
  let mark: HTMLElement | undefined
  let afterHydration: (() => boolean) | undefined
  const landing = createBlockLanding({
    rows: () => untrack(deps.rows),
    reveal(row, blockId) {
      const session = untrack(deps.sessionId)
      revealBlock(deps.disclosure, session, row, blockId)
      if (!untrack(selected) || row.kind === "turnFold") return
      const block = row.kind === "toolGroup" ? row.members.find(member => blockIdentity(member) === blockId) : row
      const open = (key: string) => {
        if (!deps.disclosure.state(session, key)().open) deps.disclosure.setOpen(session, key, true)
      }
      if (block?.kind === "tool" || block?.kind === "thinking") open(blockId)
      if (block?.kind === "userMessage") {
        open(blockId)
        open(personTextKey(deps.disclosure, session, block))
        open(`initial:${block.id}`)
      }
    },
    center(rowId, blockId) {
      const scroller = deps.scroller()
      const row = scroller?.querySelector<HTMLElement>(`.row[data-block="${CSS.escape(rowId)}"]`)
      if (!row || !scroller) return false
      const hit = untrack(selected)
      if (hit) {
        const source = row.querySelector<HTMLElement>(`[data-find-block="${CSS.escape(blockId)}"]`)
          ?? row.querySelector<HTMLElement>(".block.assistant, .user-text, .thinking-body")
        const paint = () => {
          // A mounted excerpt belongs to the row, but never to its source.
          if (!source && mark?.isConnected) return false
          const spot = renderedMatch(source ?? row, hit.context)
          if (!spot) return false
          const hadExcerpt = mark?.isConnected
          setExcerpt(undefined)
          deps.onLand()
          CSS.highlights.set("flywheel-find", new Highlight(spot.range))
          // Removing the excerpt moves the output up before we center it.
          const rect = hadExcerpt ? spot.range.getClientRects()[0] ?? spot.rect : spot.rect
          const pane = scroller.getBoundingClientRect()
          const covered = coveredHeights(scroller)
          const top = pane.top + covered.top
          const bottom = pane.bottom - covered.bottom
          scroller.scrollBy({ top: (rect.top + rect.bottom - top - bottom) / 2, behavior: "instant" })
          return true
        }
        if (!paint()) {
          setExcerpt(hit)
          if (!mark?.isConnected) return false
          deps.onLand()
          mark.scrollIntoView({ block: "center", behavior: "instant" })
          const pending = source?.querySelector<HTMLElement>("[data-expansion-pending]") ?? row.querySelector<HTMLElement>("[data-expansion-pending]")
          if (CSS.highlights && source && pending) {
            // The transcript already observes the pending attribute. Retry
            // once when the body settles, without reopening a closed call.
            afterHydration = () => {
              if (pending.isConnected && pending.dataset.expansionPending !== undefined) return false
              afterHydration = undefined
              if (!source.isConnected || !mark?.isConnected || !paint()) return false
              deps.rememberReaderAnchor()
              return true
            }
          }
        }
      } else {
        const block = untrack(deps.blocks).find(entry => blockIdentity(entry) === blockId)
        const callInGroup = () => {
          const call = row.querySelector<HTMLElement>(`[data-find-block="${CSS.escape(blockId)}"]`)
          // A call has no height until its group and its shared line paint open.
          return call?.offsetHeight ? call : undefined
        }
        const target = block?.kind !== "tool" ? row
          : block.watchCommand ? [...row.querySelectorAll<HTMLElement>("[data-watch-tool]")].find(header => header.dataset.watchTool === block.id)
          : rowId === blockId ? row : callInGroup()
        if (!target) return false
        const fromStart = deps.fromStart(blockId)
        deps.onLand()
        const covered = coveredHeights(scroller)
        const room = scroller.clientHeight - covered.top - covered.bottom
        target.scrollIntoView({ block: fromStart || target.offsetHeight > room ? "start" : "center", behavior: "instant" })
      }
      deps.rememberReaderAnchor()
      return true
    },
  })
  createEffect(on(client.markedBlock, blockId => {
    setExcerpt(undefined)
    landing.land(blockId)
    if (untrack(selected)) onCleanup(() => {
      afterHydration = undefined
      CSS.highlights?.delete("flywheel-find")
    })
  }, { defer: true }))
  return {
    reconcile: () => afterHydration?.() ?? landing.reconcile(),
    markedRow,
    excerpt: (identity: Accessor<string>) =>
      <Show when={markedRow() === identity() && excerpt()?.context}>{context =>
        <div class="find-source">{context().before}<mark ref={element => { mark = element }}>{context().match}</mark>{context().after}</div>
      }</Show>,
  }
}
