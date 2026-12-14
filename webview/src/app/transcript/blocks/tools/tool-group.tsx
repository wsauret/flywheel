import { Key } from "@solid-primitives/keyed"
import { type Accessor, batch, createMemo, type JSX, Match, Show, Switch } from "solid-js"

import type { FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { blockIdentity } from "../../../../../../src/protocol/transcript/block-identity.js"
import { messageDisclosureEntry } from "../../../../../../src/protocol/client/chat/message-sender.js"
import type { ReadRun } from "../../../../../../src/protocol/client/chat/transcript/tool-run-category.js"
import { toolGroupView } from "../../../../../../src/protocol/client/chat/transcript/transcript-model.js"
import { rowBlockIdentities, rowIdentity, toolGroupKeys, type ToolGroup, type PresentedWebBlock } from "../../../../client/session/residents/tool-runs.js"
import { type BlockProps, type createToolPresentation, ToolRow } from "../blocks.js"
import { CompactToolRow } from "../compact-tool-row.js"
import { Icon, ICONS } from "../../../controls/icons.js"
import type { BlockDisclosure } from "../block-disclosure.js"
import { BlockTime, RowTime } from "../../reading/row-time.js"

type GroupRow = ToolGroup["members"][number] | ReadRun

function compactRead(row: GroupRow) {
  return row.kind === "readRun" || (row.kind === "tool" && row.action === "file_read") ? row : undefined
}

/** The heading and the keyed children stay mounted through changes of mode. */
export function ToolGroupBlock(props: {
  group: ToolGroup
  /** The resident tail can receive more calls before the turn settles. */
  tailCanGrow: boolean
  sessionId: string
  disclosure: BlockDisclosure
  processStatus?: BlockProps["processStatus"]
  row: (child: Accessor<PresentedWebBlock>, inlineTime?: boolean) => JSX.Element
  presentation: (entry: Accessor<FrontendToolEntry>, key: Accessor<string>) => ReturnType<typeof createToolPresentation>
  /** Opens a file a compact read row names; absent where the host opens no files. */
  onOpenFile?: ((path: string, executionCwd: string | undefined) => void) | undefined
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
  const preview = () => view().mode === "preview"
  // Even a preview that fits can hide individual read disclosures.
  const full = createMemo(() => view().full && !(preview() && view().rows.some(compactRead)))
  const tally = createMemo(() => view().tally)
  const scriptInterrupted = () => props.group.status === "interrupted" && !tally().interrupted
  const collapsedCommand = () => {
    const entry = props.group.members.length === 1 ? props.group.members[0] : undefined
    return entry?.kind === "tool" && view().active && view().mode === "collapsed" ? entry : undefined
  }
  const empty = () => props.group.members.length === 0
  const toggle = () => {
    if (empty()) return
    const open = !full()
    batch(() => {
      props.disclosure.setOpen(props.sessionId, choiceKey(), open)
      if (open) return
      for (const member of props.group.members) {
        const key = member.kind === "system" && member.watch ? `watch:${member.id}` : blockIdentity(member)
        if (props.disclosure.state(props.sessionId, key)().open) props.disclosure.setOpen(props.sessionId, key, false)
      }
    })
  }
  return (
    <div class="block chain tool-group" data-tool-stretch={props.group.id} classList={{ open: full() }}>
      <RowTime timestamp={props.group.timestamp} end={props.group.endTimestamp} running={view().active} always={view().active} />
      <div class="tool-head">
        <button class="disclosure tool-group-head" classList={{ static: empty() }}
          aria-expanded={empty() ? undefined : full()} onClick={toggle}>
          <span class="chevron">{view().active ? <span class="marker-dot live" /> : empty() ? <span class="marker-dot" /> : full() ? "▾" : "▸"}</span>
          <span class="tool-group-summary">
            <Icon path={tally().commands >= tally().tools ? ICONS.terminal : ICONS.list} />
            <span>{tally().heading}</span>
            <Show when={tally().outcome}>{" "}<span class="tool-group-outcome">{tally().outcome}</span></Show>
          </span>
          <Show when={scriptInterrupted()}><span>Interrupted</span></Show>
        </button>
        <Show when={collapsedCommand()}>{entry => props.presentation(entry, () => blockIdentity(entry())).actions}</Show>
      </div>
      <div class={preview() ? "group-body live-preview" : "group-body"}>
        <Key<GroupRow> each={view().rows} by={rowIdentity}>
          {row => {
            const call = createMemo((): FrontendToolEntry | undefined => {
              const current = row()
              if (current.kind === "tool") return current
              return current.kind === "userMessage" ? messageDisclosureEntry(current, current.from) : undefined
            })
            const native = (): PresentedWebBlock | undefined => {
              const current = row()
              return current.kind === "readRun" ? undefined : current
            }
            return <Switch>
              <Match when={preview() && compactRead(row())}>{entry => <CompactToolRow row={entry()} onOpenFile={props.onOpenFile} inPreview hideTime />}</Match>
              <Match when={call()}>{entry => {
                const item = props.presentation(entry, () => rowIdentity(row()))
                return <ToolRow entry={entry()} tool={item} onOpenOutput={() => {
                  if (preview()) props.disclosure.setOpen(props.sessionId, choiceKey(), true)
                }}
                  meta={<Show when={!preview() && native()}>{block =>
                    <BlockTime block={block()} processStatus={props.processStatus} inline />
                  }</Show>} />
              }}</Match>
              <Match when={native()}>{entry => props.row(entry, true)}</Match>
            </Switch>
          }}
        </Key>
      </div>
    </div>
  )
}
