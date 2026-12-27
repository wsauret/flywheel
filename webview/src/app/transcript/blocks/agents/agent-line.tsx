import { Show, type JSX } from "solid-js"
import type { WorkflowAgentDetail } from "../../../../../../src/protocol/client/work/workflow/workflow-card.js"
import "../../../../styles/agent-line.css"

/** The cells shared by workflow agents and delegated agents. The caller owns
 *  the row, its grid, navigation, and any full-size workflow figures. */
export function AgentLineCells(props: {
  readonly glyph: string
  readonly label?: string
  readonly detail: WorkflowAgentDetail | undefined
  readonly time?: string
  readonly beforeDetail?: JSX.Element
  readonly tone?: "running" | "done" | "warning" | "failed" | "muted"
}) {
  return <>
    <span class="workflow-card-head">
      <span class="workflow-card-branch" /><span class="workflow-card-glyph">{props.glyph}</span>
      <Show when={props.label !== undefined}>
        <span class="workflow-card-label" classList={{ "keep-end": /[/\\]|\)$/.test(props.label ?? "") }} title={props.label}><bdi>{props.label}</bdi></span>
      </Show>
    </span>
    {props.beforeDetail}
    <span class="workflow-card-detail" classList={{
      "tone-failed": props.tone === undefined ? props.detail?.kind === "reason" : props.tone === "failed",
      "tone-warning": props.tone === "warning",
    }}>
      {props.detail?.environment === undefined ? "" : `${props.detail.environment} · `}<span class="workflow-card-tool">{props.detail?.kind === "activity" ? props.detail.tool : ""}</span>{props.detail?.kind === "activity" ? " " : ""}{props.detail?.text ?? ""}
    </span>
    <Show when={props.time !== undefined}><span class="workflow-card-time">{props.time}</span></Show>
  </>
}
