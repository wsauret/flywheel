import { Key } from "@solid-primitives/keyed"
import { type Accessor, batch, createMemo, type JSX, Show } from "solid-js"

import type { FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { blockIdentity } from "../../../../../../src/protocol/transcript/block-identity.js"
import { messageDisclosureEntry } from "../../../../../../src/protocol/client/chat/message-sender.js"
import { toolGroupView } from "../../../../../../src/protocol/client/chat/transcript/transcript-model.js"
import { foldReadRuns } from "../../../../../../src/protocol/client/chat/transcript/tool-run-category.js"
import { rowBlockIdentities, toolGroupKeys, type ToolGroup, type PresentedWebBlock } from "../../../../client/session/residents/tool-runs.js"
import { type BlockProps, type createToolPresentation, type ToolProps, ToolRow } from "../blocks.js"
import { Icon, ICONS } from "../../../controls/icons.js"
import type { BlockDisclosure } from "../block-disclosure.js"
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
  presentation: (entry: Accessor<FrontendToolEntry>, key: Accessor<string>, run?: Accessor<ToolProps["readRun"]>) => ReturnType<typeof createToolPresentation>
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
  const group = createMemo(() => toolGroupView(props.group.members))
  const view = createMemo(() => group()({
    closed: props.group.endTimestamp !== undefined,
    tailCanGrow: props.tailCanGrow,
    processStatus: props.processStatus,
    choice: choice(),
  }))
  const open = () => view().open
  const rows = createMemo(() => view().rows)
  // Folding changes the headings, never the keyed list. A previously opened
  // call or a Find landing on any member opens the whole run.
  const runs = createMemo(() => {
    const byMember = new Map<string, NonNullable<ToolProps["readRun"]>>()
    for (const row of foldReadRuns(rows())) {
      if (row.kind !== "readRun") continue
      const ids = row.members.map(blockIdentity)
      const opened = createMemo(() => ids.some(id => props.disclosure.state(props.sessionId, id)().open))
      const run = {
        id: row.id, detail: row.presentation.detail, active: row.status === "active", open: opened,
        toggle: () => batch(() => {
          if (!opened()) return props.disclosure.setOpen(props.sessionId, row.id, true)
          for (const id of ids) {
            if (props.disclosure.state(props.sessionId, id)().open) props.disclosure.setOpen(props.sessionId, id, false)
          }
        }),
      }
      for (const id of ids) byMember.set(id, run)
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
      for (const member of props.group.members) {
        const key = member.kind === "system" && member.watch ? `watch:${member.id}` : blockIdentity(member)
        if (props.disclosure.state(props.sessionId, key)().open) props.disclosure.setOpen(props.sessionId, key, false)
      }
    })
  }
  return (
    <div class="block chain tool-group" data-tool-stretch={props.group.id} classList={{ open: open() }}>
      <RowTime timestamp={props.group.timestamp} end={props.group.endTimestamp} running={view().active} always={view().active} />
      <div class="tool-head">
        <button class="disclosure tool-group-head" classList={{ static: empty() }}
          aria-expanded={empty() ? undefined : open()} onClick={toggle}>
          <span class="chevron">{view().active ? <span class="marker-dot live" /> : empty() ? <span class="marker-dot" /> : open() ? "▾" : "▸"}</span>
          <span class="tool-group-summary">
            <Icon path={tally().commands >= tally().tools ? ICONS.terminal : ICONS.list} />
            <span>{tally().heading}</span>
            <Show when={tally().outcome}>{" "}<span class="tool-group-outcome">{tally().outcome}</span></Show>
          </span>
          <Show when={scriptInterrupted()}><span>Interrupted</span></Show>
        </button>
        <Show when={collapsedCommand()}>{entry => props.presentation(entry, () => blockIdentity(entry())).actions}</Show>
      </div>
      <div class="group-body">
        <Key each={rows()} by={blockIdentity}>
          {row => {
            const call = createMemo((): FrontendToolEntry | undefined => {
              const current = row()
              if (current.kind === "tool") return current
              return current.kind === "userMessage" ? messageDisclosureEntry(current, current.from) : undefined
            })
            return <Show when={call()} fallback={props.row(row, true)}>{entry => {
              const key = () => blockIdentity(row())
              const item = props.presentation(entry, key, () => runs().get(key()))
              return <ToolRow entry={entry()} tool={item}
                onOpenOutput={() => props.disclosure.setOpen(props.sessionId, choiceKey(), true)}
                meta={<BlockTime block={row()} processStatus={props.processStatus} inline />} />
            }}</Show>
          }}
        </Key>
      </div>
    </div>
  )
}
