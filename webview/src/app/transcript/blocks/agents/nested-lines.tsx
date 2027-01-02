import { createEffect, createMemo, Index, Show, useContext } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import { MARK_LABELS } from "../../../../../../src/protocol/client/work/background-index.js"
import { nestedAgentWords, nestedClockRuns, nestedGroupWords, type NestedAgentLine, type NestedGroupLine, type NestedLine } from "../../../../../../src/protocol/client/work/nested-agents.js"
import { ClientContext, useClientExtensions } from "../../../client-context.js"
import { WorkMark } from "../../../work/work-mark.js"
import { TranscriptClock } from "../../reading/row-time.js"

type SelectSession = (sessionId: string, label: string) => void

/** Each agent with the group line that stands right over it. A group line enters with its first agent: an insertion
 *  before the agent in one list would take the agent out of the page for a moment, which loses its focus. */
function withGroups(lines: readonly NestedLine[]) {
  return lines.flatMap((agent, index) => {
    if (agent.kind === "group") return []
    const over = lines[index - 1]
    return [{ agent, group: over?.kind === "group" ? over : undefined }]
  })
}

/** The agents under a subagent, whose times end at one edge (PI-INTERACTION-330). */
export function NestedLines(props: { readonly lines: readonly NestedLine[] | undefined; readonly onSelectSession: SelectSession }) {
  const clock = useContext(TranscriptClock)
  const ticks = createMemo(() => props.lines?.some(nestedClockRuns) === true)
  createEffect(() => { if (ticks()) clock?.hold() })
  return <div class="nested-lines">
    <Key each={withGroups(props.lines ?? [])} by={({ agent }) => agent.key}>{item => {
      const agent = createMemo(() => item().agent)
      return <div class="nested-item">
        <Show when={item().group}>{group => <GroupLine line={group()} />}</Show>
        <AgentLine line={agent()} onSelectSession={props.onSelectSession} />
      </div>
    }}</Key>
  </div>
}

function Rails(props: { readonly line: NestedLine }) {
  return <Index each={props.line.rails}>{rail => <span class="agent-rail" data-rail={rail()} />}</Index>
}

/** Names the type and the model of the agents under it. It has no session, so it opens nothing. */
function GroupLine(props: { readonly line: NestedGroupLine }) {
  const words = createMemo(() => nestedGroupWords(props.line))
  return <div class="nested-line nested-group">
    <div class="nested-line-main"><Rails line={props.line} />
      <div class="nested-group-words">{words().count} <span class="agent-line-persona">{words().persona}</span> {words().noun} <span class="nested-model">{"·\xa0"}{words().model}</span></div>
    </div>
  </div>
}

function AgentLine(props: { readonly line: NestedAgentLine; readonly onSelectSession: SelectSession }) {
  const client = useContext(ClientContext)
  const clock = useContext(TranscriptClock)
  const extensions = useClientExtensions()
  const row = () => props.line.row
  const words = createMemo(() => nestedAgentWords(props.line, nestedClockRuns(props.line) ? clock?.now() ?? Date.now() : 0))
  const open = () => {
    const { target } = row()
    if (target?.kind === "session") props.onSelectSession(target.sessionId, words().goal)
    else if (target !== undefined) extensions.some(extension => extension.openTarget?.(target))
  }
  const beside = () => { const { target } = row(); return target?.kind === "session" && client?.openChild() === target.sessionId }
  return <div class="nested-line nested-agent" data-beside={beside() || undefined} data-opens={props.line.opens ? "" : undefined}>
    <div class="nested-line-main"><Rails line={props.line} />
      <button type="button" class="agent-line-open" aria-current={beside() || undefined} aria-disabled={row().target === undefined || undefined} title={row().target === undefined ? undefined : "Open this agent"} onClick={open}>
        <WorkMark mark={words().mark} label={MARK_LABELS[words().mark]} />
        <span class="nested-words">
          <Show when={words().persona}>{persona => <span class="nested-persona"><span class="agent-line-persona">{persona()}</span>{"\xa0·\xa0"}</span>}</Show>
          <span class="agent-line-goal">{words().goal}</span>
          <Show when={words().model}>{model => <span class="nested-model"><span class="nested-separator">{"\xa0·\xa0"}</span>{model()}</span>}</Show>
          <span class="nested-end">
            <Show when={words().state}>{state => <span class="nested-state" data-failed={state().failed || undefined}>{state().text}</span>}</Show>
            <Show when={words().time}>{time => <>{words().state === undefined ? "" : "\xa0·\xa0"}<span class="nested-time" data-room={time().room}>{time().text}</span></>}</Show>
          </span>
        </span>
      </button>
    </div>
  </div>
}
