/** @jsxImportSource @opentui/solid */

import type { ChildCardStatus } from "../../../protocol/client/work/session-controls.js"
import type { ToolStreamingText } from "@infra/substrate/events/output-blocks"
import type { BoxRenderable } from "@opentui/core"
import { type Accessor, Match, Show, Switch } from "solid-js"
import { allowSelectionStart } from "@tui/terminal/selection.js"
import type { DiffColorMode } from "../../../orchestration/config/schema/schema.js"
import { QuestionHistoryBlock } from "./tools/question-history-block.js"
import { DegradedBlock } from "./degraded-block.js"
import { DividerBlock, SystemBlock } from "./system-block.js"
import { TextBlock } from "./messages/text-block.js"
import { ThinkingBlock } from "./messages/thinking-block.js"
import { ToolEntry } from "./tools/tool-entry.js"
import { AgentGroupBlock } from "./agents/agent-group-block.js"
import { ToolRunBlock } from "./tools/tool-run-block.js"
import { UserMessageBlock } from "./messages/user-message-block.js"
import { visibleBlockIdentity, type PresentedTerminalRow } from "./visible-output-blocks.js"
import { FindBlockScope } from "@tui/context/find/find-highlight.js"
import { useLandingBackground } from "@tui/context/transcript/landing-highlight.js"
import type { RowProcessControls } from "./stop-affordance.js"
import type { RoleAssignmentView } from "../../../protocol/auth/role-protocol-types.js"

interface StreamingToolTextById { readonly [toolUseId: string]: ToolStreamingText }
export interface BlockRendererProps {
  block: PresentedTerminalRow
  streamingToolText?: StreamingToolTextById
  showThinking?: boolean
  diffColors?: Accessor<DiffColorMode>
  historical?: boolean
  /** Only a live window at the end of a running turn can gain calls. */
  tailCanGrow?: boolean
  /** Fetch omitted bodies through the transcript owner, using durable block identity.
   * Image-bearing messages request their body on mount; diff-bearing blocks request it on disclosure. */
  onHydrateBody?: (blockId: string) => void
  /** True once the block can no longer receive streaming appends (anything but
   *  the tail block of a live view). Settled markdown takes the cached lex. */
  settled?: boolean
  processControls?: RowProcessControls
  roleView?: (sessionId: string) => RoleAssignmentView | undefined
  /** The session whose transcript holds the row, for reads such as a
   *  question's images. */
  sessionId?: string | undefined
  /** What a child session waits on, such as "Waiting on parent", for its card. */
  childStatus?: (sessionId: string) => ChildCardStatus
}

export function BlockRenderer(props: BlockRendererProps) {
  const identity = () => visibleBlockIdentity(props.block)
  // Tool rows, cards, and user messages mark a landing themselves; any other
  // block is marked here, as when a find lands on it but cannot point at the words.
  const landingBackground = useLandingBackground(() => {
    const kind = props.block.kind
    return kind === "tool" || kind === "toolRun" || kind === "agentGroup" || kind === "userMessage" ? [] : [identity().slice(identity().indexOf(":") + 1)]
  })
  return (
    <Show when={props.block.kind !== "thinking" || props.showThinking}>
      <FindBlockScope value={identity}>
      <box flexDirection="column" backgroundColor={landingBackground()}>
        <box height={1} width="100%" ref={(el: BoxRenderable) => { allowSelectionStart(el) }} />
        {/* Discriminated-union dispatch (Open/Closed in docs/elegance.md): new block kinds extend AnyBlock and add a Match here. */}
        <Switch>
          <Match when={props.block.kind === "text" ? props.block : undefined}>
            {(block) => <TextBlock block={block()} settled={props.settled} />}
          </Match>
          <Match when={props.block.kind === "tool" ? props.block : undefined}>
            {(block) => <ToolEntry block={block()} streamingToolText={props.streamingToolText} diffColors={props.diffColors} onHydrateBody={props.onHydrateBody} rowControls={props.processControls} />}
          </Match>
          {/* Two group row kinds, two components: agent groups are durable
            * subagent runs with lifecycle and collapse; tool runs are the
            * TUI-local display fold of consecutive standalone tool calls. */}
          {/* A workflow outlives the turn that launched it, so its card in
            * settled history keeps its controls: the held row admits them. */}
          <Match when={props.block.kind === "agentGroup" ? props.block : undefined}>
            {(block) => (
              <AgentGroupBlock
                block={block()}
                processControls={props.historical === true && block().containerKind !== "workflow" ? undefined : props.processControls}
                roleView={props.roleView}
                childStatus={props.childStatus}
              />
            )}
          </Match>
          <Match when={props.block.kind === "toolRun" ? props.block : undefined}>
            {(block) => <ToolRunBlock block={block()} tailCanGrow={props.tailCanGrow === true} streamingToolText={props.streamingToolText} onHydrateBody={props.onHydrateBody} processControls={props.processControls} />}
          </Match>
          <Match when={props.block.kind === "system" ? props.block : undefined}>
            {(block) => <SystemBlock block={block()} diffColors={props.diffColors} />}
          </Match>
          <Match when={props.block.kind === "degraded" ? props.block : undefined}>
            {(block) => <DegradedBlock block={block()} />}
          </Match>
          <Match when={props.block.kind === "divider" ? props.block : undefined}>
            {(block) => <DividerBlock block={block()} />}
          </Match>
          <Match when={props.showThinking && props.block.kind === "thinking" ? props.block : undefined}>
            {(block) => <ThinkingBlock block={block()} showContent={true} />}
          </Match>
          <Match when={props.block.kind === "userMessage" ? props.block : undefined}>
            {(block) => <UserMessageBlock block={block()} onHydrateBody={props.onHydrateBody} />}
          </Match>
          <Match when={props.block.kind === "question" ? props.block : undefined}>
            {(block) => <QuestionHistoryBlock block={block()} sessionId={props.sessionId} />}
          </Match>
        </Switch>
      </box>
      </FindBlockScope>
    </Show>
  )
}
