import { bold as stBold, fg as stFg, underline as stUnderline, type RGBA, type TextChunk } from "@opentui/core"
import type { ToolPresentation, WorkflowAgentState } from "../../../../infra/substrate/events/output-blocks.js"
import type { WorkflowAgentDetail } from "../../../../protocol/client/work/workflow/workflow-card.js"
import { workflowAgentGlyph } from "../../../../protocol/client/work/workflow/workflow-outline.js"
import { chunksWidth, displayWidth, fitChunks } from "../../../terminal/text.js"
import { agentStateColor } from "./workflow-palette.js"

export interface AgentLineTheme {
  readonly text: RGBA
  readonly textMuted: RGBA
  readonly phaseName: RGBA
  readonly agentName: RGBA
  readonly primary: RGBA
  readonly success: RGBA
  readonly error: RGBA
  readonly warning: RGBA
  readonly borderSubtle: RGBA
  readonly chatCodeType: RGBA
}

/** Fits both columns, giving up the sentence before the right-hand time. */
export function spread(left: readonly TextChunk[], right: readonly TextChunk[], width: number, theme: AgentLineTheme): TextChunk[] {
  const rightWidth = chunksWidth(right)
  const shown = fitChunks(left, Math.max(0, width - rightWidth - (rightWidth > 0 ? 1 : 0)))
  return [...shown, stFg(theme.text)(" ".repeat(Math.max(0, width - chunksWidth(shown) - rightWidth))), ...right]
}

export function activityChunks(activity: ToolPresentation, theme: AgentLineTheme, text = theme.text): TextChunk[] {
  return [stFg(theme.chatCodeType)(activity.name), stFg(text)(activity.detail === "" ? "" : ` ${activity.detail}`)]
}

/** The word for where an agent's tools run, before what the agent does. */
export function environmentChunks(environment: string | undefined, theme: Pick<AgentLineTheme, "textMuted">): TextChunk[] {
  return environment === undefined ? [] : [stFg(theme.textMuted)(`${environment} · `)]
}

export function detailChunks(detail: WorkflowAgentDetail | undefined, theme: AgentLineTheme, activityText = theme.text): TextChunk[] {
  if (detail === undefined) return []
  return [
    ...environmentChunks(detail.environment, theme),
    ...(detail.kind === "activity" ? activityChunks({ name: detail.tool, detail: detail.text }, theme, activityText) : [stFg(detail.kind === "reason" ? theme.error : theme.textMuted)(detail.text)]),
  ]
}

/** A phase or agent identity, with emphasis for running and parked work. */
export function head(state: WorkflowAgentState, role: "phaseName" | "agentName", name: string, width: number, hovered: boolean, theme: AgentLineTheme): TextChunk[] {
  const emphasis = state === "running" || state === "parked"
  const text = stFg(theme[role])(name)
  return [
    stFg(agentStateColor(state, theme))(workflowAgentGlyph(state)),
    stFg(theme.text)(" "),
    hovered ? stUnderline(stBold(text)) : emphasis ? stBold(text) : text,
    stFg(theme.text)(" ".repeat(Math.max(0, width - displayWidth(name)))),
  ]
}

/** Nested entries share their compact goal and state layout at every depth. */
export function agentLineChunks(goal: readonly TextChunk[], fact: WorkflowAgentDetail, width: number, theme: AgentLineTheme): TextChunk[] {
  const right = detailChunks(fact, theme)
  const gap = 2
  const start = Math.max(0, Math.min(Math.max(Math.floor(width * 0.4), chunksWidth(goal) + gap), width - chunksWidth(right)))
  const shown = fitChunks(goal, Math.max(0, start - gap))
  return [...shown, stFg(theme.text)(" ".repeat(start - chunksWidth(shown))), ...fitChunks(right, width - start)]
}
