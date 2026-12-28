/** @jsxImportSource @opentui/solid */

import { StyledText, bg as stBg, bold as stBold, fg as stFg, type MouseEvent, type RGBA, type TextChunk } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { createMemo, Index } from "solid-js"
import type { AgentGroupBlock, WorkflowAgentState, WorkflowCard } from "../../../../infra/substrate/events/output-blocks.js"
import { CHIT_SLOTS } from "../../../../protocol/client/work/workflow/workflow-chits.js"
import { blendToward } from "../../../context/theme/color-contrast.js"
import { workflowCardLines, workflowCardTime, workflowPhaseCount, type WorkflowCardBarPart, type WorkflowCardChoices, type WorkflowCardCopy, type WorkflowCardLine } from "../../../../protocol/client/work/workflow/workflow-card.js"
import type { WorkflowOutline } from "../../../../protocol/client/work/workflow/workflow-outline.js"
import { workflowSeatRoleText } from "../../../../protocol/client/work/workflow/workflow-agent.js"
import type { SummaryPart } from "../../../../protocol/client/work/workflow/workflow-progress.js"
import type { WorkflowAgentLive } from "../../../../protocol/session/workflow-view-protocol-types.js"
import { useHoverHighlight } from "../../../components/controls/use-hover-highlight.js"
import { hitsDrawnContent } from "../../../terminal/content-hit.js"
import { bindStyledTextContent } from "../../../context/find/reactive-text.js"
import { hasSelectedCells } from "../../../terminal/selection.js"
import { chunksWidth, displayWidth, fitChunks, graphemes } from "../../../terminal/text.js"
import { workflowChitChunks } from "./workflow-palette.js"
import { activityChunks, detailChunks, environmentChunks, head, spread } from "./agent-line.js"

/** The widest the card's box gets, borders included. */
const CARD_MAX_WIDTH = 100
/** From this box width, the card uses its wide chit slots. */
const WIDE_BOX_WIDTH = 80
/** Below this width, which a pane of 46 columns gives, the card draws no
 *  box: its plan bar, one folded line of the plan, and the agents of the
 *  phase that needs attention. */
const NARROW_WIDTH = 44
const COUNT_WIDTH = 5
const TIME_WIDTH = 7
/** From this width, the full-size card also names each agent's persona and
 *  brief when the agents of a phase differ. Its lines always take the
 *  frame's whole width, so a summary is cut only once the frame is full. */
const FULL_ROLE_WIDTH = 120
/** The selection mark of the full-size card, before every line. */
const MARK_WIDTH = 2
const GAP = "  "
/** The indent of an agent line under its phase in the box, before its
 *  tree glyph. A narrow card draws its tree from its left edge. */
const TREE_INDENT = "  "

/** Whether a card `width` columns wide is narrow: it draws no box, and its
 *  header puts its controls on a line of their own. */
export function isNarrowWorkflowCard(width: number): boolean {
  return width < NARROW_WIDTH
}

interface WorkflowCardTheme {
  readonly background: RGBA
  readonly backgroundElement: RGBA
  readonly text: RGBA
  readonly textBright: RGBA
  readonly textMuted: RGBA
  readonly primary: RGBA
  readonly phaseName: RGBA
  readonly agentName: RGBA
  readonly borderSubtle: RGBA
  readonly success: RGBA
  readonly error: RGBA
  readonly warning: RGBA
  readonly chatCodeType: RGBA
}

/** What a selection of a card line does: open an agent's view, expand or
 *  fold a phase, or list every agent of a phase in place. */
export type WorkflowCardAction =
  | { readonly kind: "agent"; readonly agentNodeId: string; readonly state: WorkflowAgentState }
  /** Opens the run's model settings at the record of an agent that has not started. */
  | { readonly kind: "configure"; readonly agentNodeId: string }
  | { readonly kind: "phase"; readonly key: string }
  | { readonly kind: "counted"; readonly key: string }

/** One line of the card as the terminal draws it, styled for whether the
 *  pointer is over it. */
export interface WorkflowCardRow {
  readonly key: string
  readonly heading?: true
  readonly action?: WorkflowCardAction
  /** The phase of an agent line of the full-size card, where Left moves. */
  readonly phaseKey?: string
  readonly expanded?: boolean
  readonly content: (hovered: boolean) => readonly TextChunk[]
}

export interface WorkflowCardInput {
  readonly card: WorkflowCard
  readonly outline?: WorkflowOutline | undefined
  readonly status: AgentGroupBlock["status"]
  /** The workflow's `workflow_live` value, or none while the client holds
   *  none. */
  readonly live: readonly WorkflowAgentLive[]
  readonly choices?: WorkflowCardChoices | undefined
  readonly notice?: string | undefined
  /** Present on a forked chat's copy, whose lines at most open agents. */
  readonly copy?: WorkflowCardCopy | undefined
  readonly width: number
  readonly now: number
  readonly hovered: boolean
  readonly theme: WorkflowCardTheme
  /** The model and effort that serve an agent, by its agent node id, or
   *  that an agent whose line `configures` starts with. A card without it
   *  names no model. */
  readonly modelLabel?: ((agentNodeId: string, configures: boolean) => string | undefined) | undefined
}

type PhaseLine = Extract<WorkflowCardLine, { readonly kind: "phase" }>
type AgentLine = Extract<WorkflowCardLine, { readonly kind: "agent" }>

function toneColor(tone: SummaryPart["tone"], theme: WorkflowCardTheme): RGBA {
  switch (tone) {
    case "done": return theme.success
    case "failed": return theme.error
    case "muted":
    case "plain": return theme.textMuted
  }
}

function settled(state: WorkflowAgentState): boolean {
  return state === "done" || state === "failed" || state === "skipped"
}

function pad(text: string, width: number, end: "start" | "end"): string {
  const room = Math.max(0, width - displayWidth(text))
  return end === "start" ? `${" ".repeat(room)}${text}` : `${text}${" ".repeat(room)}`
}

/** The quiet column of a phase line: the newest call of its running agent,
 *  the agents of a phase of named agents that has not started, each in the
 *  colour of an agent's name, or what the phase did. */
function phaseQuietChunks(line: PhaseLine, theme: WorkflowCardTheme): TextChunk[] {
  if (line.activity !== undefined) return activityChunks(line.activity, theme)
  if (line.agentNames !== undefined) return line.agentNames.flatMap((name, index) => [...(index === 0 ? [] : [stFg(theme.textMuted)(" · ")]), stFg(theme.agentName)(name)])
  return line.detail === undefined ? [] : [stFg(toneColor(line.detail.tone, theme))(line.detail.text), ...(line.failure ? [stFg(theme.error)(line.failure)] : [])]
}

/** The title of a phase line, with the mark of a person's choice. */
function phaseTitle(line: PhaseLine): string {
  return line.toggles ? `${line.title} ${line.expanded ? "▾" : "▸"}` : line.title
}

interface Layout {
  readonly inner: number
  readonly slots: { readonly plan: number; readonly phase: number }
  readonly identityWidth: number
  readonly columns: ReadonlyMap<string, { model: number; placement: number; role: number }>
  readonly indent: string
}

function modelColor(theme: WorkflowCardTheme): RGBA {
  return blendToward(theme.textMuted, theme.primary, 0.3)
}

function cardLayout(lines: readonly WorkflowCardLine[], inner: number, slots: Layout["slots"], theme: WorkflowCardTheme, full: boolean): Layout {
  const agents = lines.filter((line): line is AgentLine => line.kind === "agent")
  const phases = lines.filter((line): line is PhaseLine => line.kind === "phase")
  const half = Math.floor((inner - TIME_WIDTH - 1) / 2)
  const identityWidth = Math.min(half, Math.max(0,
    ...phases.map(line => (line.section ? GAP.length : 0) + 2 + displayWidth(phaseTitle(line)) + (line.chits ? 1 + chunksWidth(workflowChitChunks(line.chits, slots.phase, theme)) : 0)),
    ...agents.map(line => (line.section ? GAP.length : 0) + TREE_INDENT.length + 4 + displayWidth(line.label)),
  ))
  const columns = new Map<string, { model: number; placement: number; role: number }>()
  for (const [key, rows] of Map.groupBy(agents, line => line.phaseKey)) {
    const placement = columnWidth(rows.map(line => line.environment ?? ""))
    const model = columnWidth(rows.map(line => line.model ?? ""))
    const role = full && inner >= FULL_ROLE_WIDTH ? columnWidth(rows.map(line => workflowSeatRoleText(line.seat))) : 0
    const room = inner - TIME_WIDTH - identityWidth - GAP.length - placement - 10
    columns.set(key, { model: model <= room ? model : 0, placement, role: role + model <= room ? role : 0 })
  }
  return { inner, slots, identityWidth, columns, indent: TREE_INDENT }
}

function columnWidth(texts: readonly string[]): number {
  const widest = Math.max(0, ...texts.map(displayWidth))
  return widest === 0 ? 0 : widest + GAP.length
}

/** What a selection of a phase line does on either card: a phase with
 *  agent lines expands or folds, and a phase of one agent, which has no
 *  agent line, opens its agent once it started. */
function phaseAction(line: PhaseLine): WorkflowCardAction | undefined {
  if (line.toggles) return { kind: "phase", key: line.key }
  return line.agentNodeId === undefined ? undefined : agentAction({ agentNodeId: line.agentNodeId, state: line.state, opens: line.opens, configures: line.configures })
}

/** What a selection of an agent does on either card: an agent that started
 *  opens, and one that has not started opens the run's model settings at its
 *  record (PI-INTERACTION-170). */
function agentAction(line: Pick<AgentLine, "agentNodeId" | "state" | "opens" | "configures">): WorkflowCardAction | undefined {
  if (line.opens) return { kind: "agent", agentNodeId: line.agentNodeId, state: line.state }
  return line.configures ? { kind: "configure", agentNodeId: line.agentNodeId } : undefined
}

function phaseRow(line: PhaseLine, layout: Layout, input: Pick<WorkflowCardInput, "theme" | "now">): WorkflowCardRow {
  const { theme } = input
  const slots = Math.max(5, Math.min(layout.slots.phase, layout.identityWidth - 3 - displayWidth(phaseTitle(line))))
  const count = workflowPhaseCount(line, slots)
  const figures = count && layout.inner >= NARROW_WIDTH ? pad(count, COUNT_WIDTH, "start") : count
  const body = phaseQuietChunks(line, theme)
  const action = phaseAction(line)
  const room = layout.inner - displayWidth(figures) - TIME_WIDTH - 1
  const location = line.environment ?? ""
  const available = room - displayWidth(location) - GAP.length
  const identityWidth = Math.min(layout.identityWidth, available)
  const chits = line.chits ? workflowChitChunks(line.chits, slots, theme) : []
  const toggle = line.toggles ? line.expanded ? " ▾" : " ▸" : ""
  const tail = [...(toggle ? [stFg(theme.textMuted)(toggle)] : []), ...(chits.length ? [stFg(theme.text)(" "), ...chits] : [])]
  const alone = !tail.length && !body.length && !line.model && !location
  const width = alone ? room : Math.min(available, Math.max(identityWidth, chunksWidth(tail) + 2 + displayWidth(line.title)))
  const detailRoom = body.length ? GAP.length + Math.min(16, chunksWidth(body)) : 0
  const model = line.model && displayWidth(line.model) + width + detailRoom + (location ? 3 : 0) <= available ? line.model : ""
  const metadata = [
    ...(model ? [stFg(modelColor(theme))(model)] : []),
    ...(location ? [stFg(theme.textMuted)((model ? " · " : "") + location)] : []),
    ...(body.length && (location || model) ? [stFg(theme.text)(GAP)] : []),
  ]
  return {
    key: `phase:${line.key}`,
    expanded: line.expanded,
    ...(action === undefined ? {} : { action }),
    content: (hovered) => {
      const time = workflowCardTime(line, input.now)
      const right = [stFg(theme.textMuted)(figures ? figures + pad(time, Math.max(TIME_WIDTH, displayWidth(time) + 1), "start") : time)]
      const identity = fitChunks(head(line.state, "phaseName", line.title, 0, hovered && action !== undefined, theme), width - chunksWidth(tail))
      const title = [...identity, ...tail]
      return spread([...title, stFg(theme.text)(" ".repeat(Math.max(0, width - chunksWidth(title))) + GAP), ...metadata, ...body], right, layout.inner, theme)
    },
  }
}

/** Keep the end of a path or a duplicate label's key when the name is cut. */
function agentLabel(label: string, width: number): string {
  if ((!label.endsWith(")") && !label.includes("/") && !label.includes("\\")) || displayWidth(label) <= width) return label
  const keyStart = label.lastIndexOf(" (")
  if (keyStart >= 0 && label.endsWith(")")) {
    const key = label.slice(keyStart + 1)
    if (displayWidth(key) >= width && displayWidth(key) - 2 <= width) return key.slice(1, -1)
  }
  let tail = ""
  let room = width - 1
  for (const { segment } of graphemes(label).toReversed()) {
    room -= displayWidth(segment)
    if (room < 0) break
    tail = segment + tail
  }
  return "…" + tail
}

function agentRow(line: AgentLine, layout: Layout, input: Pick<WorkflowCardInput, "theme" | "now">, showDetail = true): WorkflowCardRow {
  const { theme } = input
  const action = agentAction(line)
  const columns = layout.columns.get(line.phaseKey)
  const role = columns?.role ?? 0
  const model = columns?.model ?? 0
  const placement = columns?.placement ?? 0
  return {
    key: `agent:${line.agentNodeId}`,
    phaseKey: line.phaseKey,
    ...(action === undefined ? {} : { action }),
    content: (hovered) => {
      const time = workflowCardTime(line, input.now)
      const right = time === "" ? [] : [stFg(theme.textMuted)(time)]
      const detail = showDetail ? detailChunks(line.detail, theme) : []
      const available = layout.inner - chunksWidth(right) - 1
      const width = !detail.length && !model && !role && !placement ? available : layout.identityWidth
      const label = agentLabel(line.label, width - layout.indent.length - 4)
      const identity = fitChunks([
        stFg(theme.borderSubtle)(`${layout.indent}${line.last ? "└" : "├"} `),
        ...head(line.state, "agentName", label, 0, hovered && action !== undefined, theme),
      ], width)
      return spread([
        ...identity, stFg(theme.text)(" ".repeat(Math.max(0, layout.identityWidth - chunksWidth(identity))) + GAP),
        ...(role ? [stFg(theme.textMuted)(pad(workflowSeatRoleText(line.seat), role, "end"))] : []),
        ...(model ? [stFg(modelColor(theme))(pad(line.model ?? "", model, "end"))] : []),
        ...(placement ? [stFg(theme.textMuted)(pad(line.environment ?? "", placement, "end"))] : environmentChunks(line.environment, theme)),
        ...detail,
      ], right, layout.inner, theme)
    },
  }
}

function countedRow(line: Extract<WorkflowCardLine, { readonly kind: "counted" }>, layout: Layout, theme: WorkflowCardTheme): WorkflowCardRow {
  return {
    key: `counted:${line.phaseKey}`,
    ...(line.expands ? { action: { kind: "counted", key: line.phaseKey } } : {}),
    content: (hovered) => fitChunks([stFg(theme.borderSubtle)(`${layout.indent}└ `), stFg(hovered ? theme.textBright : theme.textMuted)(line.text)], layout.inner),
  }
}

function sectionRow(section: string, width: number, theme: WorkflowCardTheme): WorkflowCardRow {
  return {
    key: `section:${section}`,
    heading: true,
    content: () => fitChunks([stBold(stFg(theme.textMuted)(section))], width),
  }
}

function indented(row: WorkflowCardRow, theme: WorkflowCardTheme): WorkflowCardRow {
  return { ...row, content: hovered => [stFg(theme.text)(GAP), ...row.content(hovered)] }
}

/** Reserve the indent inside the identity column so the details and times stay aligned. */
function planRows(lines: readonly WorkflowCardLine[], layout: Layout, input: Pick<WorkflowCardInput, "theme" | "now">): WorkflowCardRow[] {
  const { theme } = input
  const nested = { ...layout, inner: layout.inner - GAP.length, identityWidth: layout.identityWidth - GAP.length }
  const rows: WorkflowCardRow[] = []
  for (const line of lines) {
    if (line.kind === "bar") continue
    if (line.kind === "notice" || line.kind === "fold") {
      const color = line.kind === "notice" ? theme.warning : toneColor(line.tone, theme)
      rows.push({ key: line.kind === "notice" ? "notice" : `fold:${line.text}`, content: () => fitChunks([stFg(color)(line.text)], layout.inner) })
      continue
    }
    if (line.kind === "phase" && line.sectionStart && line.section) rows.push(sectionRow(line.section, layout.inner, theme))
    const space = line.section ? nested : layout
    const row = line.kind === "phase" ? phaseRow(line, space, input)
      : line.kind === "agent" ? agentRow(line, space, input)
        : countedRow(line, space, theme)
    rows.push(line.section ? indented(row, theme) : row)
  }
  return rows
}

/** The plan bar in `width` columns: its chits in `slots`, then its label,
 *  short on a narrow card. A label that does not fit drops whole parts,
 *  never a cut word: first the units that run or an interrupt holds, which
 *  the chits already colour, then its parts from the end. The count stays. */
function barChunks(line: Extract<WorkflowCardLine, { readonly kind: "bar" }>, slots: number, short: boolean, width: number, theme: WorkflowCardTheme): TextChunk[] {
  const chits = workflowChitChunks(line.counts, slots, theme)
  const room = width - chunksWidth(chits) - GAP.length
  const words = (part: WorkflowCardBarPart) => short ? part.short : part.text
  const labelWidth = (parts: readonly WorkflowCardBarPart[]) => parts.reduce((sum, part, index) => sum + displayWidth(words(part)) + (index === 0 ? 0 : 3), 0)
  let parts = line.label
  while (parts.length > 1 && labelWidth(parts) > room) {
    const active = parts.findLastIndex((part, index) => index > 0 && part.tone === "plain")
    const dropped = active > 0 ? active : parts.length - 1
    parts = parts.filter((_, index) => index !== dropped)
  }
  return [...chits, stFg(theme.text)(GAP), ...workflowProgressChunks(parts, theme, short)]
}

/** The words of a workflow's progress, such as `7/21 done · 11 running`,
 *  in the colours of the plan bar, or in their short form. */
export function workflowProgressChunks(parts: readonly WorkflowCardBarPart[], theme: WorkflowCardTheme, short = false): TextChunk[] {
  return parts.flatMap((part, index) => [...(index === 0 ? [] : [stFg(theme.textMuted)(" · ")]), stFg(part.tone === "plain" ? theme.text : toneColor(part.tone, theme))(short ? part.short : part.text)])
}

/** The rows of a card in `width` columns: its box, or below
 *  {@link NARROW_WIDTH} the narrow form. Everything here is pure, so a test
 *  reads the exact styled cells the terminal draws. */
function workflowCardRows(input: WorkflowCardInput, lines: readonly WorkflowCardLine[]): readonly WorkflowCardRow[] {
  if (isNarrowWorkflowCard(input.width)) return narrowRows(lines, input)
  const { theme } = input
  const width = Math.max(12, Math.min(CARD_MAX_WIDTH, input.width))
  const wide = width >= WIDE_BOX_WIDTH
  const slots = wide ? CHIT_SLOTS.terminalWide : CHIT_SLOTS.terminalNarrow
  const layout = cardLayout(lines, width - 4, slots, theme, false)
  const border = input.hovered ? theme.primary : theme.borderSubtle
  const framed = (row: WorkflowCardRow): WorkflowCardRow => ({
    ...row,
    content: (hovered) => {
      const chunks = row.content(hovered)
      return [stFg(border)("│ "), ...chunks, stFg(theme.text)(" ".repeat(Math.max(0, layout.inner - chunksWidth(chunks)))), stFg(border)(" │")]
    },
  })
  const rows: WorkflowCardRow[] = [{ key: "top", content: () => [stFg(border)(`╭${"─".repeat(width - 2)}╮`)] }]
  const bar = lines.find((line) => line.kind === "bar")
  if (bar !== undefined) rows.push(framed({ key: "bar", content: () => fitChunks(barChunks(bar, slots.plan, !wide, layout.inner, theme), layout.inner) }))
  for (const row of planRows(lines, layout, input)) rows.push(framed(row))
  rows.push({ key: "bottom", content: () => [stFg(border)(`╰${"─".repeat(width - 2)}╯`)] })
  return rows
}

/** A narrow card's rows: the plan bar with its short label, one line that
 *  folds the plan around the phase that needs attention, that phase's
 *  chits or newest call, and its agents with their times. */
function narrowRows(lines: readonly WorkflowCardLine[], input: WorkflowCardInput): readonly WorkflowCardRow[] {
  const { theme } = input
  const slots = CHIT_SLOTS.terminalCompact
  const phases = lines.filter((line): line is PhaseLine => line.kind === "phase")
  const attention = phases.findIndex(({ state }) => state === "running" || state === "parked" || state === "failed")
  const unsettled = phases.findIndex(({ state }) => !settled(state))
  const focus = attention >= 0 ? attention : unsettled >= 0 ? unsettled : phases.length - 1
  const phase = phases[focus]
  const width = input.width - (phase?.section ? GAP.length : 0)
  const before = input.card.before + Math.max(0, focus)
  const after = input.card.after + Math.max(0, phases.length - focus - 1)
  const separator = stFg(theme.textMuted)(" › ")
  const parts: TextChunk[][] = []
  if (before > 0) parts.push([stFg(theme.success)(`✓ ${before} done`)])
  if (phase !== undefined) {
    const time = phase.chits === undefined ? workflowCardTime(phase, input.now) : ""
    parts.push([...head(phase.state, "phaseName", phaseTitle(phase), 0, false, theme), ...(time === "" ? [] : [stFg(theme.textMuted)(` ${time}`)])])
  }
  if (after > 0) parts.push([stFg(theme.textMuted)(`${after} more`)])
  const bar = lines.find((line): line is Extract<WorkflowCardLine, { readonly kind: "bar" }> => line.kind === "bar")
  const action = phase && phaseAction(phase)
  const rows: WorkflowCardRow[] = [
    { key: "fold", ...(action ? { action } : {}), content: () => fitChunks(parts.flatMap((part, index) => index === 0 ? part : [separator, ...part]), width) },
  ]
  if (phase?.chits !== undefined) {
    const time = workflowCardTime(phase, input.now)
    const units = phase.chits
    const figures = [phase.count, phase.environment, units.running > 0 ? `${units.running} running` : undefined, units.parked > 0 ? `${units.parked} interrupted` : undefined, time === "" ? undefined : time].filter((part): part is string => part !== undefined)
    rows.push({ key: "focus", content: () => fitChunks([...workflowChitChunks(units, slots.phase, theme), stFg(theme.textMuted)(` ${figures.join(" · ")}`)], width) })
  } else if (phase && (phase.activity !== undefined || phase.detail !== undefined)) {
    rows.push({ key: "focus", content: () => fitChunks([stFg(theme.text)(GAP), ...environmentChunks(phase.environment, theme), ...phaseQuietChunks(phase, theme)], width) })
  }
  const own = lines.filter((line): line is AgentLine | Extract<WorkflowCardLine, { readonly kind: "counted" }> => (line.kind === "agent" || line.kind === "counted") && line.phaseKey === phase?.key)
  const longest = Math.max(0, ...own.map((line) => line.kind === "agent" ? 4 + displayWidth(line.label) : 0))
  const identityWidth = Math.min(longest + GAP.length, Math.floor((width - TIME_WIDTH - 1) / 2))
  // A narrow card has no room for a model: it keeps each agent's name, its
  // sentence while it runs, and its time.
  const layout: Layout = { inner: width, slots, identityWidth, columns: new Map(), indent: "" }
  for (const line of own) rows.push(line.kind === "counted" ? countedRow(line, layout, theme) : agentRow(line, layout, input, line.detail?.kind === "activity" || (line.state === "running" && line.detail?.kind === "state")))
  // Only the focused phase survives this fold, even when it was not the section's first visible phase.
  return [
    ...(bar === undefined ? [] : [{ key: "bar", content: () => fitChunks(barChunks(bar, slots.plan, true, input.width, theme), input.width) }]),
    ...(phase?.section ? [sectionRow(phase.section, input.width, theme), ...rows.map(row => indented(row, theme))] : rows),
  ]
}

/** What the full-size card reads beyond the inline card's input: the
 *  outline that it folded, whose seats its lines name, and
 *  the selected line. */
export interface WorkflowFullCardInput extends Omit<WorkflowCardInput, "hovered"> {
  readonly outline: WorkflowOutline
  /** Read as each line draws, so a new selection redraws the lines and
   *  folds nothing again. */
  readonly selected: () => string | undefined
}

/** The rows of the full-size card, and its plan bar, which stays at the
 *  foot of the viewer outside the scroller. */
export interface WorkflowFullCardRows {
  readonly rows: readonly WorkflowCardRow[]
  readonly bar: WorkflowCardRow | undefined
}

/** Selection stays outside the tree, independent of the phase's fold mark. */
export function workflowFullCardRows(input: WorkflowFullCardInput): WorkflowFullCardRows {
  const lines = workflowCardLines(input.card, { status: input.status, live: input.live, outline: input.outline, modelLabel: input.modelLabel, ...(input.choices === undefined ? {} : { choices: input.choices }) })
  const { theme } = input
  const inner = Math.max(24, input.width) - MARK_WIDTH
  const slots = CHIT_SLOTS.terminalFull
  const layout = cardLayout(lines, inner, slots, theme, true)
  const progress = lines.find(line => line.kind === "bar")
  const bar = progress && { key: "bar", content: () => [stFg(theme.text)(" ".repeat(MARK_WIDTH)), ...fitChunks(barChunks(progress, Math.min(slots.plan, Math.floor(inner / 2)), false, inner, theme), inner)] }
  const rows = planRows(lines, layout, input).map((row): WorkflowCardRow => ({
    ...row,
    content: hovered => {
      const selected = input.selected() === row.key
      const chunks = [stFg(theme.text)(selected ? "> " : " ".repeat(MARK_WIDTH)), ...row.content(hovered)]
      return selected ? chunks.map(chunk => stBg(theme.backgroundElement)(chunk)) : chunks
    },
  }))
  return { rows, bar }
}

/** The rows of a workflow card. Selecting an agent that started opens it
 *  through `onAction`, as does selecting a phase of one agent; selecting
 *  any other phase expands or folds it, and selecting
 *  its counted line lists every agent in place. Section headings ignore clicks.
 *  Other clicks fall through to the card, which opens the workflow. */
export function WorkflowCardBox(props: Omit<WorkflowCardInput, "now"> & {
  readonly now: () => number
  readonly onAction?: ((action: WorkflowCardAction) => void) | undefined
}) {
  const renderer = useRenderer()
  const lines = createMemo(() => workflowCardLines(props.card, {
    status: props.status, live: props.live, outline: props.outline, modelLabel: isNarrowWorkflowCard(props.width) ? undefined : props.modelLabel,
    notice: props.notice, copy: props.copy, ...(props.choices === undefined ? {} : { choices: props.choices }),
  }))
  const rows = createMemo(() => workflowCardRows({ ...props, get now() { return props.now() } }, lines()))
  return (
    <box flexDirection="column" flexShrink={0}>
      {/* Rows keep their place as the clock ticks, so each tick rewrites
          only the text that changed. */}
      <Index each={rows()}>
        {(row) => {
          const hover = useHoverHighlight(() => row().action !== undefined && props.onAction !== undefined, hitsDrawnContent)
          const content = createMemo(() => new StyledText([...row().content(hover.hovered())]))
          const track = (event: MouseEvent) => {
            if (row().heading) return event.stopPropagation()
            hover.handlers.onMouseMove(event)
          }
          const press = (event: MouseEvent) => {
            if (row().heading) return event.stopPropagation()
            const action = row().action
            if (action === undefined || props.onAction === undefined || !hitsDrawnContent(event) || hasSelectedCells(renderer.getSelection())) return
            event.stopPropagation()
            props.onAction(action)
          }
          return (
            <box flexShrink={0} onMouseOver={track} onMouseMove={track} onMouseOut={hover.handlers.onMouseOut} onMouseUp={press}>
              <text ref={bindStyledTextContent(content)} wrapMode="none" overflow="hidden" />
            </box>
          )
        }}
      </Index>
    </box>
  )
}
