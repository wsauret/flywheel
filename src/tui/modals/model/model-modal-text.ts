import { StyledText, bold as stBold, fg as stFg, type TextChunk } from "@opentui/core"
import type { TuiTheme } from "@tui/context/theme/tui-theme"
import { displayWidth, truncateToWidth } from "../../terminal/text.js"
import type { ModelAssignmentRow, ModelOptionRow, ModelSelectionEffort } from "../../../protocol/auth/model-assignment-protocol-types.js"
import type { RuntimeAuthView } from "../../../protocol/auth/auth-status-protocol-types.js"
import { isModelTierReference } from "../../../protocol/auth/model-tier-reference.js"
import { SELECTABLE_EFFORTS } from "../../../infra/providers/llm/models/reasoning-effort.js"
import { FAST_UNAVAILABLE, formatTokenPrice, modelAssignmentMark } from "../../../protocol/client/format.js"
import { wrapHints } from "../../terminal/hint-lines.js"
import { fastSwitchOn } from "./model-modal-cost.js"
import type { ModelModalState } from "./model-modal-types.js"

const ASSIGNMENT_CURSOR_AND_SEPARATORS = 3

/** What an assignment row states after its label: the model, its effort and speed, and a mark for a personal choice. */
function assignmentPair(row: ModelAssignmentRow, auth: RuntimeAuthView | undefined, workflow: boolean) {
  // Tiers are config vocabulary, never display vocabulary. A row that resolved
  // to a tier ref means no provider listing existed, so the row names the
  // missing precondition instead; effort and source suffixes would read as if
  // a real model were assigned, so they are suppressed with it.
  const unresolved = isModelTierReference(row.model)
  const mark = unresolved ? undefined : modelAssignmentMark(row, workflow)
  const sourceLabel = mark ? `  ${mark}` : ""
  const model = unresolved ? unresolvedAssignmentLabel(auth) : row.model
  const effortSuffix = unresolved ? "" : `${row.effort === undefined ? "" : ` ${effortDisplayLabel(row.effort)}`}${row.runsFast ? " fast" : ""}`
  return { model, effortSuffix, sourceLabel }
}

/** The cells that a row of `width` cells leaves for its label when it states its pair in full. Negative when the pair alone is wider. */
export function assignmentLabelRoom(row: ModelAssignmentRow, width: number, auth: RuntimeAuthView | undefined, workflow = false): number {
  const { model, effortSuffix, sourceLabel } = assignmentPair(row, auth, workflow)
  return width - ASSIGNMENT_CURSOR_AND_SEPARATORS - displayWidth(model) - displayWidth(effortSuffix) - displayWidth(sourceLabel)
}

export function modelAssignmentText(row: ModelAssignmentRow, selected: boolean, theme: TuiTheme, labelWidth: number, width: number, labelStyle: "plain" | "heading" = "plain", auth?: RuntimeAuthView, workflow = false): StyledText {
  const headingLabel = labelStyle === "heading"
  const { model, effortSuffix, sourceLabel } = assignmentPair(row, auth, workflow)
  // Exact model identity affects capability and cost, so the assignment label yields space first.
  const fixedWidth = ASSIGNMENT_CURSOR_AND_SEPARATORS - (headingLabel ? 1 : 0) + displayWidth(effortSuffix) + displayWidth(sourceLabel)
  const fieldsWidth = Math.max(0, width - fixedWidth)
  const renderedLabelWidth = Math.min(labelWidth + (headingLabel ? 1 : 0), Math.max(0, fieldsWidth - displayWidth(model)))
  const renderedLabel = truncateToWidth(row.label, renderedLabelWidth)
  const labelText = `${headingLabel ? "" : " "}${renderedLabel}${" ".repeat(renderedLabelWidth - displayWidth(renderedLabel))}`
  const modelLabel = truncateToWidth(model, fieldsWidth - renderedLabelWidth)
  const chunks: TextChunk[] = [
    stFg(selected ? theme.primary : theme.textMuted)(selected ? ">" : " "),
    headingLabel ? stBold(stFg(theme.text)(labelText)) : stFg(theme.text)(labelText),
    stFg(theme.textSubtle)(` ${modelLabel}${effortSuffix}`),
  ]
  if (sourceLabel) chunks.push(stFg(theme.textMuted)(sourceLabel))
  return new StyledText(chunks)
}

const METER_CELLS = SELECTABLE_EFFORTS.length
const MIN_EFFORT_WORD_CELLS = 6
const MIN_LABEL_CELLS = 12

/** Reserve the widest effort name and marker run across the list so the
 *  columns stay aligned when the user changes effort. */
export interface ModelLabelColumn {
  readonly labelWidth: number
  readonly effortWidth: number
  readonly markersWidth: number
  /** Whether any row of the list offers Fast, so every row keeps a column for its mark. */
  readonly offersFast: boolean
}

export function modelLabelColumn(rows: readonly ModelOptionRow[]): ModelLabelColumn {
  return {
    labelWidth: Math.max(MIN_LABEL_CELLS, ...rows.map((row) => displayWidth(modelOptionLabel(row)))),
    effortWidth: Math.max(MIN_EFFORT_WORD_CELLS, ...rows.flatMap((row) => row.efforts.map((effort) => effortDisplayLabel(effort).length))),
    markersWidth: Math.max(0, ...rows.map((row) => displayWidth(rowMarkers(row).map((marker) => marker.text).join("")))),
    offersFast: rows.some((row) => row.fast !== undefined),
  }
}

function modelOptionLabel(row: ModelOptionRow): string {
  return row.inherit ? `${row.label}${inheritDetail(row)}` : row.label
}

/** The mark of a model that offers Fast, with the space before it: one chevron at standard speed, two while Fast is on. */
const FAST_MARKS = {
  on: { text: " »", tone: "primary" },
  off: { text: " ›", tone: "textMuted" },
} as const satisfies { readonly [state: string]: RowMarker }
const FAST_MARK_CELLS = 2

interface RowMarker {
  readonly text: string
  readonly tone: "textMuted" | "primary"
}

// One symbol each, because every column a marker takes comes off the model names.
const DEFAULT_MARKER = { text: " ★", tone: "textMuted" } as const satisfies RowMarker
const CURRENT_MARKER = { text: " ●", tone: "primary" } as const satisfies RowMarker

function rowMarkers(row: ModelOptionRow): RowMarker[] {
  const markers: RowMarker[] = []
  if (row.roleDefault) markers.push(DEFAULT_MARKER)
  if (row.current) markers.push(CURRENT_MARKER)
  return markers
}

/** The key to the row markers, in the order that a row shows them. It names Fast only for a list that offers it. */
export function markerKeyText(theme: TuiTheme, offersFast: boolean): StyledText {
  return new StyledText([
    ...(offersFast ? [stFg(theme[FAST_MARKS.on.tone])(FAST_MARKS.on.text), stFg(theme.textMuted)(" fast ")] : []),
    stFg(theme[DEFAULT_MARKER.tone])(DEFAULT_MARKER.text),
    stFg(theme.textMuted)(" default "),
    stFg(theme[CURRENT_MARKER.tone])(CURRENT_MARKER.text),
    stFg(theme.textMuted)(" current"),
  ])
}

/** A picker row: cursor, label column, effort meter and word, Fast mark, then markers.
 *  Narrow rows omit the meter, the mark, and the markers to retain the name and effort word.
 *  A row that cannot be selected shows its reason instead of effort.
 *  Picker rows name the model only: the access provider is resolved
 *  from the family chain at request time, so it is not part of the choice. */
export function modelText(
  row: ModelOptionRow,
  selected: boolean,
  theme: TuiTheme,
  width: number,
  column = modelLabelColumn([row]),
  pendingEffort?: ModelSelectionEffort,
  pendingSpeed?: ModelModalState["pendingSpeed"],
): StyledText {
  const reason = !row.selectable && row.reason ? row.reason : undefined
  const showsEffort = reason === undefined && row.efforts.length > 0
  const effort = pendingEffort ?? row.effort
  const effortColumnsWidth = 2 + METER_CELLS + 1 + column.effortWidth + (column.offersFast ? FAST_MARK_CELLS : 0)
  const unreservedWidth = width - 2 /* cursor and leading space */ - column.markersWidth
  // Every row of a list turns compact at the same width, with or without an effort of its own.
  const compact = unreservedWidth - effortColumnsWidth < MIN_LABEL_CELLS
  // A model can offer Fast without an effort to choose. Its mark stays in the column of the other marks.
  const showsFast = !compact && reason === undefined && row.fast !== undefined
  const word = effortDisplayLabel(effort).padEnd(column.effortWidth)
  const markers = compact ? [] : rowMarkers(row).map((marker) => stFg(theme[marker.tone])(marker.text))
  // The refusal must keep space beside the name even when the badges yield.
  const reasonWidth = compact && reason ? Math.min(displayWidth(reason) + 1, Math.max(0, width - 2 - MIN_LABEL_CELLS)) : 0
  const labelCell = compact
    ? Math.max(0, Math.min(column.labelWidth, width - 2 - (showsEffort ? 1 + word.length : 0) - reasonWidth))
    : Math.min(column.labelWidth, unreservedWidth - (showsEffort || showsFast ? effortColumnsWidth : 0))
  const label = labelChunks(row, labelCell, theme)
  const labelPad = labelCell - label.reduce((total, chunk) => total + displayWidth(chunk.text), 0)
  const chunks: TextChunk[] = [
    stFg(selected ? theme.primary : theme.textMuted)(selected ? ">" : " "),
    stFg(theme.text)(" "),
    ...label,
    stFg(theme.text)(" ".repeat(labelPad)),
  ]
  if (showsEffort) {
    // The inherit row's effort belongs to the parent role, so it never takes
    // the selected emphasis: the arrows do not act on it.
    const emphasized = selected && !row.inherit
    if (!compact) chunks.push(stFg(theme.text)("  "), ...effortMeter(row, effort, emphasized, theme))
    chunks.push(stFg(emphasized ? theme.primary : theme.textMuted)(` ${word}`))
  }
  if (showsFast) {
    const mark = fastMark(fastSwitchOn(row, pendingSpeed))
    if (!showsEffort) chunks.push(stFg(theme.text)(" ".repeat(effortColumnsWidth - FAST_MARK_CELLS)))
    chunks.push(stFg(theme[mark.tone])(mark.text))
  } else if (showsEffort && !compact && column.offersFast) chunks.push(stFg(theme.text)(" ".repeat(FAST_MARK_CELLS)))
  chunks.push(...markers)
  if (reason) {
    const usedWidth = chunks.reduce((total, chunk) => total + displayWidth(chunk.text), 0)
    const reasonText = truncateToWidth(` ${reason}`, width - usedWidth)
    if (reasonText) chunks.push(stFg(theme.warning)(reasonText))
  }
  return new StyledText(chunks)
}

function fastMark(on: boolean): RowMarker {
  return on ? FAST_MARKS.on : FAST_MARKS.off
}

function fastState(on: boolean): string {
  return `${fastMark(on).text.trim()} Fast ${on ? "on" : "off"}`
}

function otherSpeedPrice(option: ModelOptionRow, on: boolean): string {
  const cost = on ? option.cost : option.fast?.cost
  if (cost === undefined) return on ? "faster replies" : "faster, price not stated"
  return `${on ? "standard is" : "faster at"} ${formatTokenPrice(cost.input)} in, ${formatTokenPrice(cost.output)} out`
}

/** The state of Fast on a model that offers it, then the provider's own words, or the price at the other speed when
 *  the provider gives none: the prices above the line are those of the speed in force. */
function wrappedFastLine(option: ModelOptionRow, on: boolean, width: number): readonly string[] {
  return wrapHints(`${fastState(on)} · ${option.fast?.description ?? otherSpeedPrice(option, on)}`.split(" "), width, " ")
}

const unavailableFastLine = (width: number) => wrapHints(`Fast: ${FAST_UNAVAILABLE}`.split(" "), width, " ")

/** The rows that the Fast line of a model takes in the taller of its two states. */
export function fastLineHeight(option: ModelOptionRow, width: number): number {
  return option.fast === undefined ? unavailableFastLine(width).length : Math.max(wrappedFastLine(option, true, width).length, wrappedFastLine(option, false, width).length)
}

/** The line under the prices that says whether Fast is on. An unavailable model explains the missing switch. */
export function fastLineText(option: ModelOptionRow | undefined, on: boolean, theme: TuiTheme, width: number): StyledText {
  if (!option) return new StyledText([])
  if (!option.fast) return new StyledText([stFg(theme.textMuted)(unavailableFastLine(width).join("\n"))])
  const text = wrappedFastLine(option, on, width).join("\n")
  const stateLength = fastState(on).length
  return new StyledText([stFg(theme[fastMark(on).tone])(text.slice(0, stateLength)), stFg(theme.textMuted)(text.slice(stateLength))])
}

function labelChunks(row: ModelOptionRow, labelCell: number, theme: TuiTheme): TextChunk[] {
  const label = truncateToWidth(row.label, labelCell)
  if (!row.inherit) return [stFg(row.selectable ? theme.text : theme.textMuted)(label)]
  return [
    stFg(theme.primary)(label),
    stFg(theme.textSubtle)(truncateToWidth(inheritDetail(row), labelCell - displayWidth(label))),
  ]
}

function inheritDetail(row: ModelOptionRow): string {
  return ` · ${row.inheritModel ?? ""}`
}

/** Hollow cells keep the level readable even when the terminal maps both colors to the same shade. */
function effortMeter(row: ModelOptionRow, effort: ModelSelectionEffort, emphasized: boolean, theme: TuiTheme): TextChunk[] {
  const filled = row.efforts.indexOf(effort) + 1
  const filledColor = !row.selectable ? theme.textSubtle : emphasized ? theme.primary : theme.text
  return [
    stFg(filledColor)("■".repeat(filled)),
    stFg(theme.textMuted)("□".repeat(row.efforts.length - filled).padEnd(METER_CELLS - filled)),
  ]
}

const EFFORT_DISPLAY_LABELS = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "X-high",
  max: "Max",
  ultra: "Ultra",
  adaptive: "Adaptive",
} satisfies { readonly [effort in ModelSelectionEffort]: string }

function effortDisplayLabel(effort: ModelSelectionEffort): string {
  return EFFORT_DISPLAY_LABELS[effort]
}

function unresolvedAssignmentLabel(auth: RuntimeAuthView | undefined): string {
  if (auth === undefined) return "checking provider models"
  const configured = auth.providers.filter((provider) => provider.group === "model" && provider.modelCapable && provider.configured)
  if (configured.length === 0) return "no provider connected"
  if (configured.some((provider) => provider.catalog === undefined)) return "checking provider models"
  if (configured.some((provider) => provider.catalog?.kind === "unavailable" && provider.catalog.reason === "authentication-invalid")) return "reconnect provider"
  return "provider models unavailable"
}

/** The highlighted model's providers by full name in resolution order, with the one that would serve now in the
 *  accent color. With no provider listed it says so. */
export function providerChainText(providers: ModelOptionRow["providers"], theme: TuiTheme): StyledText {
  const muted = stFg(theme.textMuted)
  if (providers.length === 0) return new StyledText([muted("Providers: None available")])
  return new StyledText([
    muted("Providers: "),
    ...providers.flatMap((provider, index) => [
      ...(index === 0 ? [] : [muted(" → ")]),
      (provider.serving ? stFg(theme.accent) : muted)(provider.name),
    ]),
  ])
}
