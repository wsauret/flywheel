/** @jsxImportSource @opentui/solid */

import type { ToolStreamingText } from "@infra/substrate/events/output-blocks"
import { formatMoment } from "../../../../protocol/client/format.js"
import { toolGroupView } from "../../../../protocol/client/chat/transcript/transcript-model.js"
import { foldCallRows, type CallLine } from "../../../../protocol/client/chat/transcript/tool-run-category.js"
import { StyledText, fg as stFg, type BoxRenderable, type Renderable, type TextChunk } from "@opentui/core"
import { useTheme } from "@tui/context/theme"
import { createMeasuredWidth } from "@tui/components/layout/create-measured-width.js"
import { bindStyledTextContent } from "@tui/context/find/reactive-text.js"
import { useRowWidth } from "@tui/context/transcript/row-width.js"
import { useBlockDisclosure } from "@tui/context/transcript/block-disclosure.js"
import { useScrollPreserve } from "@tui/context/transcript/scroll-preserve.js"
import { Key } from "@solid-primitives/keyed"
import { batch, createComputed, createMemo, on, Show } from "solid-js"
import { BlockFrame, BLOCK_GUTTER_WIDTH } from "../block-frame.js"
import { BlankVerticalBarBorder, TreeRailBorder } from "../border.js"
import { useHeaderToggle } from "../use-body-toggle.js"
import type { ToolRenderEntry } from "../tool-entry-helpers.js"
import { chunkDisplayWidth, truncateChunks } from "./tool-row-wrap.js"
import { ToolRow } from "./tool-row.js"
import { callLineKey, toolRowBody } from "./tool-row-body.js"
import type { RowProcessControls } from "../stop-affordance.js"
import { toolRunDisclosureKey, type ToolRun } from "../visible-output-blocks.js"
import { FindBlockScope } from "@tui/context/find/find-highlight.js"
import { blockIdentity } from "../../../../protocol/transcript/block-identity.js"

interface StreamingToolTextById { readonly [toolUseId: string]: ToolStreamingText }

interface ToolRunBlockProps {
  block: ToolRun
  tailCanGrow: boolean
  streamingToolText?: StreamingToolTextById
  /** Forwarded to exec rows for lazy historical output hydration. */
  onHydrateBody?: (blockId: string) => void
  processControls?: RowProcessControls
}

type CallRow = ToolRenderEntry | CallLine

function rowIdentity(row: CallRow): string {
  return row.kind === "callLine" ? row.id : row.disclosureId ?? blockIdentity(row)
}

interface RowSlot {
  readonly key: string
  /** A call, or the line that its first call heads. */
  readonly row: CallRow
  /** The line is open. */
  readonly open: boolean
  /** The open line that the call is a row of its own in. Calls stand on an inner rail, one step inside
   *  their heading. Reads show their target and output on the rail of the group. */
  readonly within: "calls" | "reads" | undefined
  /** The row before it on the same rail. */
  readonly previous: CallRow | undefined
  /** No row follows it on the same rail. */
  readonly last: boolean
  /** No row follows its line on the rail of the group. */
  readonly lineLast: boolean
}

/** How far the calls of an open line stand inside its heading, in columns. A call outside a line leaves
 *  them free on its right, so it wraps the same when a line forms around it (PI-INTERACTION-098). */
const LINE_INDENT = 2

const callCount = (row: CallRow): number => row.kind === "callLine" ? row.members.length : 1

function sameSlot(one: RowSlot, other: RowSlot): boolean {
  return one.row === other.row && one.open === other.open && one.within === other.within && one.previous === other.previous
    && one.last === other.last && one.lineLast === other.lineLast
}

/** Calls keep their mounted rows when a settled singleton loses its group heading. */
export function ToolRunBlock(props: ToolRunBlockProps) {
  const { theme } = useTheme()
  const disclosure = useBlockDisclosure()
  const { holdRow, standIn } = useScrollPreserve()
  const key = () => toolRunDisclosureKey(props.block)
  const group = createMemo(() => toolGroupView(props.block.children, props.block.status === "active"))
  const view = createMemo(() => group()({
    closed: props.block.closed,
    tailCanGrow: props.tailCanGrow,
    processStatus: props.processControls?.status(),
    choice: disclosure.disclosure(key()),
  }))
  const single = createMemo(() => view().single)
  const visibleMembers = createMemo(() => view().rows)
  const visibleRows = createMemo(() => foldCallRows(visibleMembers()))
  const open = () => view().open
  const keepOpen = () => disclosure.setDisclosure(key(), true)
  const headerToggle = useHeaderToggle(() => props.block.children.length > 0, () => batch(() => {
    const closing = open()
    disclosure.setDisclosure(key(), !closing)
    if (closing) closeCalls(props.block.children)
  }))
  function closeCalls(calls: readonly ToolRenderEntry[]) {
    for (const call of calls) for (const choice of [callLineKey(call), toolRowBody(call, {}).key]) {
      if (disclosure.disclosure(choice)) disclosure.setDisclosure(choice, false)
    }
  }
  // Seeded from the shared row width minus the BlockFrame gutter, so rows
  // wrap into their final shape on the mount frame; the element measurement
  // remains the drift-healing authority.
  const rowWidth = useRowWidth()
  const measured = createMeasuredWidth(() => rowWidth.width() - BLOCK_GUTTER_WIDTH)

  const tally = createMemo(() => view().tally)
  const scriptInterrupted = () => props.block.status === "paused" && tally().interrupted === 0
  const headerContent = createMemo(() => {
    const { heading, outcome, compactOutcome } = tally()
    const muted = stFg(theme.textMuted)
    const width = measured.width()
    const label = stFg(view().active ? theme.text : theme.textMuted)(heading)
    const suffix: TextChunk[] = []
    if (scriptInterrupted()) suffix.push(stFg(theme.error)(heading ? " Interrupted" : "Interrupted"))
    if (heading) suffix.push(muted(` ${open() ? "▾" : "▸"}`))
    const time = open() && !single() ? formatMoment(view().earliestCall ?? props.block.timestamp) : ""
    const spare = width - chunkDisplayWidth([label, ...suffix])
    const clock = time.length + 1 <= spare ? time : time.slice(-5)
    if (clock) suffix.push(muted(` ${clock}`))
    const shown = outcome.length + 1 + (clock ? clock.length + 1 : 0) <= spare ? outcome : compactOutcome
    if (shown) suffix.unshift(muted(` ${shown}`))
    return new StyledText([...truncateChunks([label], width - chunkDisplayWidth(suffix), muted("…")), ...suffix])
  })

  /** A call opened on its own, by Find, or before a page of older calls joined
   *  its line keeps the line open, whichever member it is. */
  const lineOpen = (line: CallLine) => line.members.some(member =>
    disclosure.disclosure(callLineKey(member)) || disclosure.disclosure(toolRowBody(member, {}).key))

  /** Each call holds the choice, so both parts stay open when a call in the middle leaves, as when it goes to the background. */
  const keepLineOpen = (line: CallLine) => {
    for (const member of line.members) disclosure.setDisclosure(callLineKey(member), true)
  }

  const lineAround = (call: ToolRenderEntry) => visibleRows().find((row): row is CallLine => row.kind === "callLine" && row.members.includes(call))

  /** The rows of the group by key, in the order they show. A call keeps its
   *  key, and so its mounted row, when an open line forms around it or
   *  dissolves (PI-INTERACTION-062). A line that forms closed takes over the
   *  row of its first call as its heading, and a new row shows that call once
   *  the reader opens the line. A row without a change keeps its slot. */
  const slots = createMemo<ReadonlyMap<string, RowSlot>>(before => {
    const rows = visibleRows()
    const next = new Map<string, RowSlot>()
    /** A call and the line that it heads can both show, so they share two keys.
     *  Each keeps the key that it has. One that is new takes the row of the
     *  other when that leaves, or else the free key. */
    const keysOf = (id: string) => {
      const spare = `${id}#2`
      const held = (kind: CallRow["kind"]) => [id, spare].find(candidate => before?.get(candidate)?.row.kind === kind)
      const [call, line] = [held("tool"), held("callLine")]
      const besides = (taken: string) => taken === id ? spare : id
      const heading = line ?? (call ? besides(call) : id)
      return { alone: call ?? line ?? id, closed: line ?? call ?? id, heading, first: call ?? besides(heading) }
    }
    const add = (slot: RowSlot) => {
      const shown = before?.get(slot.key)
      next.set(slot.key, shown && sameSlot(shown, slot) ? shown : slot)
    }
    for (const [index, row] of rows.entries()) {
      const keys = keysOf(rowIdentity(row))
      const lineLast = index === rows.length - 1
      const rail = { previous: rows[index - 1], last: lineLast, lineLast, within: undefined }
      if (row.kind !== "callLine" || !lineOpen(row)) {
        add({ key: row.kind === "callLine" ? keys.closed : keys.alone, row, open: false, ...rail })
        continue
      }
      add({ key: keys.heading, row, open: true, ...rail })
      for (const [at, member] of row.members.entries()) {
        add({
          key: at === 0 ? keys.first : keysOf(rowIdentity(member)).alone, row: member, open: false, within: row.reads ? "reads" : "calls",
          previous: row.members[at - 1], last: row.reads ? lineLast : at === row.members.length - 1, lineLast,
        })
      }
    }
    return next
  })

  const showsBody = (row: CallRow | undefined) => {
    if (row === undefined) return false
    if (row.kind === "callLine") return lineOpen(row)
    const body = toolRowBody(row, { streamingToolText: props.streamingToolText })
    return body.inline || (body.expandable && disclosure.disclosure(body.key) === true)
  }

  const callKeys = new WeakMap<Renderable, string>()
  /** Every row on the tree rail of the group. */
  function CallRows(list: { width: number }) {
    return <Key each={[...slots().values()]} by={slot => slot.key}>
      {slot => {
        const row = () => slot().row
        const within = createMemo(() => slot().within)
        const reads = () => within() === "reads"
        const isLast = () => slot().last
        const line = () => {
          const current = row()
          return current.kind === "callLine" ? current : undefined
        }
        const tool = (): ToolRenderEntry => {
          const current = row()
          // SAFETY: foldCallRows creates a line only for two or more members.
          return current.kind === "callLine" ? current.members[0]! : current
        }
        // A message or a notice that shows as a call never joins a line, so it keeps the full width.
        // The output of a read hangs this much deeper in a line, so it wraps the same at the full width.
        const reserved = () => line() || reads() || tool().disclosureId !== undefined ? 0 : LINE_INDENT
        const expanded = () => slot().open
        const toggle = (current: CallLine) => batch(() => {
          if (expanded()) closeCalls(current.members)
          else {
            keepOpen()
            if (current.reads) disclosure.setDisclosure(toolRowBody(tool(), {}).key, true)
            else keepLineOpen(current)
          }
        })
        const heading = () => {
          const shared = line()
          return shared && { shared, open: expanded(), toggle: () => toggle(shared) }
        }
        const active = () => props.block.status === "active"
        let box: BoxRenderable | undefined
        // The rows around the reader change before their next layout (PI-INTERACTION-098).
        // The row itself is the last child, under any spacer.
        createComputed(on(slot, (now, before) => {
          const shown = before && box?.getChildren().at(-1)
          if (!shown) return
          // A line formed open around this call, its first. Its heading goes above the calls,
          // so this call stays where it is, and so does every call after it.
          if (now.within && !before.within && now.previous === undefined) holdRow(shown)
          // A closed line took the rows of more calls. Its heading stands for them.
          else if (!now.open && now.row.kind === "callLine" && now.row.members.length > callCount(before.row)) {
            const { members } = now.row
            standIn(shown, text => {
              let node: Renderable | null = text
              while (node && !callKeys.has(node)) node = node.parent
              const callKey = node && callKeys.get(node)
              for (let i = callCount(before.row); i < members.length; i++) {
                // SAFETY: i is inside this line’s new members.
                if (callKey === rowIdentity(members[i]!)) return true
              }
              return false
            })
          }
        }))
        return (
          <box flexDirection="row" paddingRight={within() ? 0 : reserved()}>
            <Show when={within() === "calls"}>
              <box width={LINE_INDENT} flexShrink={0} border={["left"]} borderColor={theme.textMuted} customBorderChars={slot().lineLast ? BlankVerticalBarBorder : TreeRailBorder} />
            </Show>
            <box flexDirection="column" flexGrow={1} flexShrink={1} flexBasis={0} ref={(element: BoxRenderable) => { box = element; callKeys.set(element, rowIdentity(row())) }}>
              <Show when={!reads() && showsBody(slot().previous)}>
                <text fg={theme.textMuted} overflow="hidden" wrapMode="none">│</text>
              </Show>
              {/* Find counts the matches of a call in its own row, never in the heading of its line. */}
              <FindBlockScope value={() => line() ? callLineKey(tool()) : rowIdentity(tool())}>
                <ToolRow tool={tool()} line={heading()} readSection={reads()} streamingToolText={props.streamingToolText} onHydrateBody={props.onHydrateBody}
                  onToggleOutput={opened => {
                    // Closing the call that held the line open must not close the line around it.
                    const around = within() ? lineAround(tool()) : undefined
                    if (around) keepLineOpen(around)
                    if (opened) keepOpen()
                  }}
                  rowControls={props.processControls} availWidth={list.width - reserved()} awaitsCall={isLast() && active()}
                  interrupted={props.block.status === "paused"} hideStatusIcon padLeft={0}
                  connector={single() ? undefined : reads() ? isLast() ? "  " : "│ " : isLast() ? "└ " : "├ "} continuationConnector={isLast() ? undefined : "│"} />
              </FindBlockScope>
            </box>
          </box>
        )
      }}
    </Key>
  }

  return (
    <BlockFrame active={() => view().active}>
      <box flexDirection="column" ref={measured.ref}>
        <Show when={single() && scriptInterrupted()}><text fg={theme.error}>Interrupted</text></Show>
        <Show when={!single()}>
          <box selectable={false} {...headerToggle.handlers} backgroundColor={headerToggle.background()}>
            <text ref={bindStyledTextContent(headerContent)} overflow="hidden" wrapMode="none" />
          </box>
        </Show>
        <CallRows width={measured.width()} />
      </box>
    </BlockFrame>
  )
}
