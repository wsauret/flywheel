import { Key } from "@solid-primitives/keyed"
import { type Accessor, batch, createMemo, type JSX, Match, on, Show, Switch } from "solid-js"

import type { FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { blockIdentity } from "../../../../../../src/protocol/transcript/block-identity.js"
import { messageDisclosureEntry } from "../../../../../../src/protocol/client/chat/message-sender.js"
import type { ReadRun } from "../../../../../../src/protocol/client/chat/transcript/tool-run-category.js"
import { toolGroupView } from "../../../../../../src/protocol/client/chat/transcript/transcript-model.js"
import { rowIdentity, toolGroupKeys, type ToolGroup, type PresentedWebBlock } from "../../../../client/session/residents/tool-runs.js"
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
  const choice = () => props.disclosure.state(props.sessionId, choiceKey())()
  const group = createMemo(() => toolGroupView(props.group.members))
  const view = createMemo(() => group()({
    closed: props.group.endTimestamp !== undefined,
    tailCanGrow: props.tailCanGrow,
    processStatus: props.processStatus,
    choice: choice().chosen ? choice().open : undefined,
  }))
  const single = () => view().mode === "single"
  const preview = () => view().mode === "preview"
  // Even a preview that fits can hide individual read disclosures.
  const full = createMemo(() => view().full && !(preview() && view().rows.some(compactRead)))
  const oneCall = createMemo(() => props.group.children.length === 1 && props.group.members.length === 1)
  // With companion notices the native rows supply all headings, in order.
  const solo = () => single() && oneCall()
  const tally = createMemo(() => view().tally)
  const scriptInterrupted = () => props.group.status === "interrupted" && !tally().interrupted
  const first = createMemo(() => props.group.children[0])
  const watch = () => solo() ? first()?.watchCommand : undefined
  const tool = createMemo(on(oneCall, only => {
    if (!only) return undefined
    // SAFETY: oneCall requires exactly one child.
    const entry = () => first()!
    // SAFETY: oneCall has exactly one native member, including a received message.
    return props.presentation(entry, () => blockIdentity(props.group.members[0]!))
  }))
  const empty = () => props.group.members.length === 0
  const toggle = () => {
    if (solo()) {
      const item = tool()
      item?.activate()
      // A prepend can turn this heading back into a group. Keep the reader's
      // open call visible unless they explicitly closed that group.
      const open = item?.expanded()
      if (open && !choice().chosen) props.disclosure.setOpen(props.sessionId, choiceKey(), true)
      // Closing a watch after a jump reverses the reveal of both levels.
      if (watch() && open === false && choice().open) props.disclosure.setOpen(props.sessionId, choiceKey(), false)
      return
    }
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
      <div class="block chain" data-tool-stretch={props.group.id} classList={{ open: solo() ? tool()?.open() ?? false : full(), "tool-group": !single(), tool: solo(), "timed-block": solo(), [`status-${first()?.status}`]: solo(), "execute-summary": solo() && first()?.runCategoryOverride === "execute" }}>
        <Show when={!single() || solo()}>
        <RowTime timestamp={props.group.timestamp} end={props.group.endTimestamp} running={view().active} always={view().active}
          text={solo() && props.group.members[0]?.kind === "userMessage" ? props.group.members[0].content : undefined} />
        <div class="tool-head">
        <button class={single() ? "disclosure" : "disclosure tool-group-head"}
          classList={{ static: single() ? tool()?.static() ?? false : empty() }}
          aria-expanded={single() ? tool()?.expanded() : empty() ? undefined : full()}
          data-expansion-pending={single() && tool()?.expansionPending() || undefined}
          data-watch-tool={watch() && first()?.id} data-watch-lines={watch()?.lineCount}
          title={single() ? tool()?.hint() : undefined}
          onClick={toggle}>
        <Show when={single()} fallback={<>
          <span class="chevron">{view().active ? <span class="marker-dot live" /> : empty() ? <span class="marker-dot" /> : full() ? "▾" : "▸"}</span>
          <span class="tool-group-summary">
            <Icon path={tally().commands >= tally().tools ? ICONS.terminal : ICONS.list} />
            <span>{tally().heading}</span>
            <Show when={tally().failed || tally().interrupted}>
              {" "}
              <span>(<Show when={tally().failed > 0}><span class="tool-group-failed">{tally().failed} failed</span></Show>
                {tally().failed && tally().interrupted ? ", " : ""}
                <Show when={tally().interrupted > 0}>{tally().interrupted} interrupted</Show>)</span>
            </Show>
          </span>
        </>}>
          {tool()?.marker}{tool()?.label}
        </Show>
        <Show when={scriptInterrupted()}><span>Interrupted</span></Show>
        </button>
        <Show when={oneCall() && view().mode === "collapsed"}>{tool()?.actions}</Show>
        </div>
        </Show>
        <div class={preview() ? "group-body live-preview" : single() ? "" : "group-body"}>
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
                  return <ToolRow entry={entry()} tool={item} hideHead={solo()}
                    meta={<Show when={!preview() && !oneCall() && native()}>{block => <>
                      <Show when={single() && scriptInterrupted()}><span>Interrupted</span></Show>
                      <BlockTime block={block()} processStatus={props.processStatus} inline />
                    </>}</Show>} />
                }}</Match>
                <Match when={native()}>{entry => props.row(entry, true)}</Match>
              </Switch>
            }}
          </Key>
        </div>
      </div>
  )
}
