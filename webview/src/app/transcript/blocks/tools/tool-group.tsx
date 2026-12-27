import { Key } from "@solid-primitives/keyed"
import { type Accessor, batch, createEffect, createMemo, on, type JSX, Show } from "solid-js"

import type { FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { blockIdentity } from "../../../../../../src/protocol/transcript/block-identity.js"
import { messageDisclosureEntry } from "../../../../../../src/protocol/client/chat/message-sender.js"
import { toolGroupView } from "../../../../../../src/protocol/client/chat/transcript/transcript-model.js"
import { foldCallRows } from "../../../../../../src/protocol/client/chat/transcript/tool-run-category.js"
import { rowBlockIdentities, toolGroupKeys, type ToolGroup, type PresentedWebBlock } from "../../../../client/session/residents/tool-runs.js"
import { type BlockProps, type createToolPresentation, type ToolProps, ToolRow } from "../blocks.js"
import { callLineKey, type BlockDisclosure } from "../block-disclosure.js"
import { BlockTime, RowTime } from "../../reading/row-time.js"

/** The heading and keyed calls stay mounted as the group grows. */
export function ToolGroupBlock(props: {
  group: ToolGroup
  /** The resident tail can receive more calls before the turn settles. */
  tailCanGrow: boolean
  sessionId: string
  disclosure: BlockDisclosure
  processStatus?: BlockProps["processStatus"]
  row: (child: Accessor<PresentedWebBlock>, inlineTime?: boolean) => JSX.Element
  /** The heading of a line comes above the own row of `call`, or leaves it. */
  onOwnRow?: (call: HTMLElement) => void
  presentation: (entry: Accessor<FrontendToolEntry>, key: Accessor<string>, line?: Accessor<ToolProps["line"]>) => ReturnType<typeof createToolPresentation>
}) {
  // The key a group renders under changes when a window keys its stretch
  // afresh, so the person's choice is found under any key the group answers to.
  const choiceKey = createMemo(() => props.disclosure.chosenKey(props.sessionId, toolGroupKeys(props.group)) ?? props.group.id)
  const choice = createMemo(() => {
    const saved = props.disclosure.state(props.sessionId, choiceKey())()
    if (saved.chosen) return saved.open
    // Restored calls can have a choice from before their group had a heading.
    return props.disclosure.chosenKey(props.sessionId, rowBlockIdentities(props.group)) !== undefined ? true : undefined
  })
  const group = createMemo(() => toolGroupView(props.group.members, props.group.status === "active"))
  const view = createMemo(() => group()({
    closed: props.group.endTimestamp !== undefined,
    tailCanGrow: props.tailCanGrow,
    processStatus: props.processStatus,
    choice: choice(),
  }))
  const single = createMemo(() => view().single)
  let header: HTMLButtonElement | undefined
  let body: HTMLDivElement | undefined
  // Capture focus before the heading leaves, then move it to the call after rendering.
  const transferFocus = createMemo(() => single() && header !== undefined && header.ownerDocument.activeElement === header)
  createEffect(on(transferFocus, move => {
    if (move) body?.querySelector<HTMLButtonElement>(".disclosure")?.focus({ preventScroll: true })
  }))
  const open = () => view().open
  const members = createMemo(() => view().rows)
  const folded = createMemo(() => foldCallRows(members()))
  // Members of a cycle belong under their own heading, not between other lines.
  const rows = createMemo(() => folded().flatMap((row): ToolGroup["members"] => row.kind === "callLine" ? row.members : [row]))
  const isOpen = (id: string) => props.disclosure.state(props.sessionId, id)().open
  const close = (keys: readonly string[]) => {
    for (const key of keys) if (isOpen(key)) props.disclosure.setOpen(props.sessionId, key, false)
  }
  // An opened call or a Find landing on any member opens the whole line.
  const lines = createMemo(() => {
    const byMember = new Map<string, NonNullable<ToolProps["line"]>>()
    for (const row of folded()) {
      if (row.kind !== "callLine") continue
      const ids = row.members.map(blockIdentity)
      const keys = ids.flatMap(id => [id, callLineKey(id)])
      const lineOpen = createMemo(() => keys.some(isOpen))
      // Each call holds the choice, so both parts stay open when a call in the middle leaves, as when it goes to the background.
      const keepOpen = () => batch(() => {
        for (const id of ids) props.disclosure.setOpen(props.sessionId, callLineKey(id), true)
      })
      const line = {
        shared: row, open: lineOpen, keepOpen,
        awaitsCall: () => props.group.status === "active" && row === folded().at(-1),
        toggle: () => batch(() => {
          if (lineOpen()) close(keys)
          else if (row.reads) props.disclosure.setOpen(props.sessionId, row.id, true)
          else keepOpen()
        }),
      }
      for (const id of ids) byMember.set(id, line)
    }
    return byMember
  })
  const tally = createMemo(() => view().tally)
  const scriptInterrupted = () => props.group.status === "interrupted" && !tally().interrupted
  const collapsedCommand = () => {
    const entry = props.group.members.length === 1 ? props.group.members[0] : undefined
    return entry?.kind === "tool" && view().active && !open() ? entry : undefined
  }
  const empty = () => props.group.members.length === 0
  const toggle = () => {
    if (empty()) return
    batch(() => {
      const closing = open()
      props.disclosure.setOpen(props.sessionId, choiceKey(), !closing)
      if (!closing) return
      close(props.group.members.flatMap(member => member.kind === "system" && member.watch ? [`watch:${member.id}`] : [blockIdentity(member), callLineKey(blockIdentity(member))]))
    })
  }
  return (
    <div class="block chain tool-group" data-tool-stretch={props.group.id} classList={{ open: open() }}>
      <RowTime timestamp={view().earliestCall ?? props.group.timestamp}
        id={single() && props.group.members[0] ? blockIdentity(props.group.members[0]) : undefined}
        end={single() ? undefined : props.group.endTimestamp}
        running={view().active} always={view().active || (open() && !single())} />
      <Show when={!single()}>
        <div class="tool-head">
          <button ref={element => { header = element }} class="disclosure tool-group-head" classList={{ static: empty() }}
            aria-expanded={empty() ? undefined : open()} onClick={toggle}>
            <span class="chevron">{view().active ? <span class="marker-dot live" /> : empty() ? <span class="marker-dot" /> : open() ? "▾" : "▸"}</span>
            <span class="tool-group-summary">
              <span>{tally().heading}</span>
              <Show when={tally().failed}>{" "}<span class="tool-group-outcome">{`(${tally().failed} failed)`}</span></Show>
            </span>
            <Show when={tally().compactOutcome}>{" "}<span class="tool-group-outcome">{tally().compactOutcome}</span></Show>
            <Show when={scriptInterrupted()}><span>Interrupted</span></Show>
          </button>
          <Show when={collapsedCommand()}>{entry => props.presentation(entry, () => blockIdentity(entry())).actions}</Show>
        </div>
      </Show>
      <div ref={element => { body = element }} class="group-body" classList={{ single: single() }}>
        <Show when={single() && scriptInterrupted()}><div class="tool-notice">Interrupted</div></Show>
        <Key each={rows()} by={blockIdentity}>
          {row => {
            const call = createMemo((): FrontendToolEntry | undefined => {
              const current = row()
              if (current.kind === "tool") return current
              return current.kind === "userMessage" ? messageDisclosureEntry(current, current.from) : undefined
            })
            return <Show when={call()} fallback={props.row(row, true)}>{entry => {
              const key = () => blockIdentity(row())
              const item = props.presentation(entry, key, () => lines().get(key()))
              return <ToolRow entry={entry()} tool={item} onOwnRow={props.onOwnRow}
                onOpenOutput={() => props.disclosure.setOpen(props.sessionId, choiceKey(), true)}
                meta={<Show when={!single()}><BlockTime block={row()} processStatus={props.processStatus} inline /></Show>} />
            }}</Show>
          }}
        </Key>
      </div>
    </div>
  )
}
