/** @jsxImportSource @opentui/solid */
import { createMemo } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import { StyledText, bold as stBold, fg as stFg, type TextChunk } from "@opentui/core"
import { nestedAgentWords, nestedClockRuns, nestedGroupWords, type NestedAgentLine, type NestedGroupLine, type NestedLine } from "../../../../protocol/client/work/nested-agents.js"
import { targetLink } from "../../../../protocol/client/session/session-links.js"
import { MARKS, markColor, NESTED_RAILS } from "../../../components/activity/background-mark.js"
import { useTheme } from "../../../context/theme.js"
import type { TuiTheme } from "../../../context/theme/tui-theme.js"
import { bindStyledTextContent } from "../../../context/find/reactive-text.js"
import { useNavigateUri } from "../../../context/navigation.js"
import { useTickPool } from "../../../context/tick-pool-context.js"
import { chunksWidth, displayWidth, fitChunks } from "../../../terminal/text.js"
import { wrapToolRowChunks } from "../tools/tool-row-wrap.js"
import { useHeaderToggle } from "../use-body-toggle.js"

/** The columns before the rails: the mark that the first level hangs from stands there on the second line. */
export const NESTED_INDENT = 2
/** The columns between what a row says and its time. */
const TIME_GAP = 2
/** A name keeps this much of itself beside its model. With less room the model takes its own line. */
const NAME_COLUMNS = 24

type RowTheme = Pick<TuiTheme, "accent" | "text" | "textBright" | "textSubtle" | "textMuted" | "primary" | "success" | "error">

/** The agents under a subagent (PI-INTERACTION-330). Their times end at one edge, at the longest row that `width` admits. */
export function NestedLines(props: { readonly lines: readonly NestedLine[]; readonly width: number }) {
  const { theme } = useTheme()
  const clock = useTickPool().createSharedTick(1000, () => props.lines.some(nestedClockRuns))
  const now = () => { clock(); return Date.now() }
  const edge = createMemo(() => Math.min(props.width, Math.max(0, ...props.lines.map((line) =>
    line.kind === "group" ? chunksWidth(groupChunks(line, theme)) + leftOf(line) : rowParts(line, now(), props.width, false, theme).needs))))
  return <Key each={props.lines} by={(line) => line.key}>{(line) => {
    // A key names one kind of line, so the kind never changes while the line stands.
    const first = line()
    return first.kind === "group"
      ? <GroupLine line={() => { const next = line(); return next.kind === "group" ? next : first }} width={props.width} />
      : <AgentRow line={() => { const next = line(); return next.kind === "agent" ? next : first }} width={props.width} edge={edge()} now={now} />
  }}</Key>
}

const leftOf = ({ rails }: NestedLine): number => NESTED_INDENT + rails.length * 2

/** The rails of a line: on its first row, or on each row after it, where what hangs from the line passes too. */
function railChunks(line: NestedLine, at: 0 | 1, theme: RowTheme): TextChunk {
  const below = at === 1 && line.opens ? NESTED_RAILS.pass[1] : ""
  return stFg(theme.textMuted)(" ".repeat(NESTED_INDENT) + line.rails.map((rail) => NESTED_RAILS[rail][at]).join("") + below)
}

function groupChunks(line: NestedGroupLine, theme: RowTheme): TextChunk[] {
  const { count, persona, noun, model } = nestedGroupWords(line)
  return [stFg(theme.textMuted)(`${count} `), stBold(stFg(theme.accent)(persona)), stFg(theme.textMuted)(` ${noun}`), stFg(theme.textSubtle)(` · ${model}`)]
}

function GroupLine(props: { readonly line: () => NestedGroupLine; readonly width: number }) {
  const { theme } = useTheme()
  const content = createMemo(() => new StyledText(wrapToolRowChunks([railChunks(props.line(), 0, theme)], groupChunks(props.line(), theme), props.width, [railChunks(props.line(), 1, theme)])))
  return <box selectable={false} width="100%"><text ref={bindStyledTextContent(content)} overflow="hidden" wrapMode="none" /></box>
}

/** What an agent's row says, and the columns that it needs to say all of it. */
function rowParts(line: NestedAgentLine, now: number, width: number, hovered: boolean, theme: RowTheme) {
  const { mark, persona, goal, model, state, time } = nestedAgentWords(line, now)
  const lead = [stFg(markColor(mark, theme))(MARKS[mark]), stFg(theme.text)(" "), ...(persona === undefined ? [] : [stBold(stFg(theme.accent)(persona)), stFg(theme.textSubtle)(" · ")])]
  const text = stFg(hovered ? theme.textBright : theme.text)(goal)
  const name = hovered ? stBold(text) : text
  const end: TextChunk[] = []
  if (state !== undefined) end.push(stFg(state.failed ? theme.error : theme.textMuted)(state.text))
  if (time !== undefined) end.push(stFg(theme.textSubtle)(state === undefined ? time.text : ` · ${time.text}`))
  const fixed = leftOf(line) + chunksWidth(lead) + TIME_GAP + chunksWidth(end) + (time === undefined ? 0 : displayWidth(time.room) - displayWidth(time.text))
  const beside = model === undefined ? [] : [stFg(theme.textSubtle)(` · ${model}`)]
  const stacked = width - fixed - chunksWidth(beside) < Math.min(NAME_COLUMNS, displayWidth(goal))
  return { lead, name, end, beside, stacked, model, needs: fixed + displayWidth(goal) + (stacked ? 0 : chunksWidth(beside)) }
}

/** One agent. Pressing it opens the agent. Only the row of an agent whose clock runs is drawn again as time passes. */
function AgentRow(props: { readonly line: () => NestedAgentLine; readonly width: number; readonly edge: number; readonly now: () => number }) {
  const { theme } = useTheme()
  const navigate = useNavigateUri()
  const uri = () => { const { target } = props.line().row; return target === undefined ? undefined : targetLink(target) }
  const action = useHeaderToggle(() => navigate !== undefined && uri() !== undefined, () => { const link = uri(); if (link !== undefined) navigate?.(link) })
  const content = createMemo(() => {
    const line = props.line()
    const { lead, name, end, beside, stacked, model } = rowParts(line, nestedClockRuns(line) ? props.now() : 0, props.width, action.hovered(), theme)
    const room = props.edge - leftOf(line) - TIME_GAP - chunksWidth(end)
    const said = stacked ? [] : beside
    const shown = [...lead, ...fitChunks([name], room - chunksWidth(lead) - chunksWidth(said)), ...said]
    const pad = " ".repeat(TIME_GAP + Math.max(0, room - chunksWidth(shown)))
    return new StyledText([
      railChunks(line, 0, theme), ...shown, stFg(theme.text)(pad), ...end,
      ...(stacked && model !== undefined ? [stFg(theme.text)("\n"), railChunks(line, 1, theme), stFg(theme.textSubtle)(line.opens ? model : `  ${model}`)] : []),
    ])
  })
  return <box selectable={false} width="100%" backgroundColor={action.background()} {...action.handlers}>
    <text ref={bindStyledTextContent(content)} overflow="hidden" wrapMode="none" />
  </box>
}
