import { RGBA, StyledText, fg as stFg, type TextChunk } from "@opentui/core"
import { formatTokenPrice } from "../../../protocol/client/format.js"
import { blendToward } from "../../context/theme/color-contrast.js"
import type { TuiTheme } from "../../context/theme/tui-theme.js"
import type { ModelOptionRow } from "../../../protocol/auth/model-assignment-protocol-types.js"
import type { ModelModalState } from "./model-modal-types.js"

const MODEL_MODAL_COST_COLUMN_WIDTH = 17
const COST_MARKER = "●"
const COST_BAR_SEGMENT = "━"

export interface ModelPrice {
  readonly input: number
  readonly output: number
  readonly cacheRead?: number
}

/** Whether the Fast switch of a model is on. A model that does not offer Fast has no switch. */
export function fastSwitchOn(option: ModelOptionRow, pendingSpeed: ModelModalState["pendingSpeed"]): boolean {
  return option.fast !== undefined && (pendingSpeed ?? option.speed) === "fast"
}

/** The price that the picker shows for a model: its fast price while its Fast switch is on (PI-MODEL-044). */
export function shownPrice(option: ModelOptionRow, pendingSpeed: ModelModalState["pendingSpeed"]): ModelPrice | undefined {
  return fastSwitchOn(option, pendingSpeed) ? option.fast?.cost : option.cost
}

export function modelModalContentWidth(modalWidth: number): number {
  return Math.max(24, modalWidth - 14)
}

function costGradient(theme: TuiTheme, width: number): RGBA[] {
  if (width <= 0) return []
  const stops = [theme.success, theme.info, theme.primary, theme.error] as const
  if (width === 1) return [stops[0]]
  return Array.from({ length: width }, (_, index) => {
    const position = index / (width - 1)
    if (position <= 1 / 3) return blendToward(stops[0], stops[1], position * 3)
    if (position <= 2 / 3) return blendToward(stops[1], stops[2], position * 3 - 1)
    return blendToward(stops[2], stops[3], position * 3 - 2)
  })
}

/** The price bar from free to `highest`, the highest input price of the listed
 *  models, with a marker at `value`. The marker sits at the square root of its
 *  share of `highest`: on a logarithmic scale one very cheap model pushes every
 *  other model to the right end, and on a linear scale one very expensive model
 *  pushes them to the left end. */
export function costBarText(value: number | undefined, highest: number, theme: TuiTheme, width: number): StyledText {
  if (highest <= 0 || width <= 0) return new StyledText([])
  const marker = value === undefined ? undefined : Math.round(Math.sqrt(value / highest) * (width - 1))
  const colors = costGradient(theme, width)
  const white = RGBA.fromInts(255, 255, 255)
  return new StyledText(colors.map((color, index) =>
    stFg(index === marker ? white : color)(index === marker ? COST_MARKER : COST_BAR_SEGMENT),
  ))
}

export function priceHeaderText(theme: TuiTheme): StyledText {
  return styledColumns(["Input", "Cached input", "Output"], theme.textMuted)
}

export function priceValueText(cost: ModelPrice | undefined, theme: TuiTheme): StyledText {
  if (!cost) return new StyledText([stFg(theme.textMuted)("Pricing unavailable")])
  const values = [perMillion(cost.input), cost.cacheRead === undefined ? "n/a" : perMillion(cost.cacheRead), perMillion(cost.output)]
  return styledColumns(values, theme.text)
}

function perMillion(value: number): string {
  return `${formatTokenPrice(value)} / 1M`
}

function styledColumns(values: readonly string[], color: RGBA): StyledText {
  const chunks: TextChunk[] = values.map((value) => stFg(color)(value.padEnd(MODEL_MODAL_COST_COLUMN_WIDTH)))
  return new StyledText(chunks)
}
