import { createMemo, createSignal, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import type { EffortOptionRow, ModelOptionRow, ModelTier, RuntimeSaveModelEffortMutation } from "../../../../../../src/protocol/auth/model-assignment-protocol-types.js"
import { fastOfferText, formatTokenPrice, FAST_UNAVAILABLE } from "../../../../../../src/protocol/client/format.js"
import { ModelOptionDetail } from "./model-option-detail.js"
import { SettingRow, SheetSwitch } from "../../controls.js"
import { SheetEmpty, SheetRow } from "../../sheet.js"

const TIERS: readonly { readonly tier: ModelTier | undefined; readonly title: string }[] = [
  { tier: "default", title: "Default" },
  { tier: "powerful", title: "Powerful" },
  { tier: "mid", title: "Mid" },
  { tier: "cheap", title: "Cheap" },
  { tier: undefined, title: "Other" },
]

/** The price of a model at the speed that would serve it: the fast price with Fast on where the model offers Fast
 *  (PI-MODEL-044). Undefined when no catalog states that price. */
function servedCost(option: ModelOptionRow, fast: boolean): ModelOptionRow["cost"] {
  return fast && option.fast !== undefined ? option.fast.cost : option.cost
}

function servedProviders(option: ModelOptionRow, fast: boolean) {
  return fast && option.fastProviders !== undefined ? option.fastProviders : option.providers
}

/** The prices beside the input price, in the words of every price line. */
function pricesAfterInput(cost: NonNullable<ModelOptionRow["cost"]>): string {
  const cached = cost.cacheRead === undefined ? "" : `${formatTokenPrice(cost.cacheRead)} cached · `
  return `${cached}${formatTokenPrice(cost.output)} out`
}

/** The models that a seat can use, grouped by tier, each with its providers,
 *  its price, and why it cannot serve when it cannot. Every picker of the
 *  client lists a seat's models with it. The picker owns the filter, because
 *  its efforts page takes the list away and Back returns to the same rows. */
export function ModelOptionList(props: {
  readonly options: readonly ModelOptionRow[]
  /** A live seat reading takes precedence over the speed of the option snapshot. */
  readonly fast?: boolean
  readonly scope?: string
  /** The rows of another seat stand in, so no row acts. */
  readonly waiting?: boolean
  readonly filter: string
  readonly onFilter: (filter: string) => void
  readonly working: (option: ModelOptionRow) => boolean
  readonly onChoose: (option: ModelOptionRow) => void
}) {
  // A catalog update can move a model to a different tier. The model, not the tier, owns its button.
  const rows = createMemo(() => {
    const query = props.filter.trim().toLowerCase()
    const matches = (option: ModelOptionRow) => option.label.toLowerCase().includes(query) || option.model?.toLowerCase().includes(query) === true
    return TIERS.flatMap(group => props.options
      .filter(option => option.tier === group.tier && matches(option))
      .map((option, index) => ({ option, heading: index === 0 ? group.title : undefined })))
  })
  const fast = (option: ModelOptionRow) => props.fast ?? option.speed === "fast"
  const cost = (option: ModelOptionRow) => servedCost(option, fast(option))
  const inputPrice = (option: ModelOptionRow) => {
    const served = cost(option)
    return served && formatTokenPrice(served.input)
  }
  // The efforts page states every price. A model that opens none states them here, as does the inherited choice, which
  // the Models sheets save at once (PI-MODEL-044).
  const otherPrices = (option: ModelOptionRow) => {
    const served = option.model !== null && offersEffortPage(option, option.efforts) ? undefined : cost(option)
    return served && pricesAfterInput(served)
  }
  return (
    <Show when={props.options.length > 0} fallback={<SheetEmpty>No models are available. Connect a provider first.</SheetEmpty>}>
      <input class="sheet-search" type="search" aria-label="Filter models" placeholder="Filter models" value={props.filter} onInput={event => props.onFilter(event.currentTarget.value)} />
      <div class="sheet-section model-price-heading"><span>{props.scope}</span><span>Input price per million tokens</span></div>
      <Show when={rows().length === 0}><SheetEmpty>No matching models.</SheetEmpty></Show>
      <Key each={rows()} by={(row) => row.option.model}>
        {(row) => {
          const option = () => row().option
          return <>
            <Show when={row().heading}>{heading => <div class="sheet-section">{heading()}</div>}</Show>
            <SheetRow
              label={<>{option().current === true ? "✓ " : ""}{option().label}</>}
              detail={<ModelOptionDetail providers={servedProviders(option(), fast(option()))} parts={[
                option().inheritModel !== undefined ? `inherits ${option().inheritModel}` : undefined,
                option().roleDefault ? "default" : undefined,
                option().selectable ? undefined : option().reason ?? "unavailable",
                otherPrices(option()),
              ]} />}
              value={inputPrice(option())}
              tone={option().selectable ? undefined : "warn"}
              working={props.working(option())}
              disabled={!option().selectable || props.waiting === true}
              onClick={() => props.onChoose(option())}
            />
          </>
        }}
      </Key>
    </Show>
  )
}

/** The Fast switch of one model (PI-MODEL-106): the provider's words on speed and usage, or the fast price beside the
 *  standard one. A model that does not offer Fast has no switch. Its row says so in the same height, because the rows
 *  under it must not move when the model or its route changes (PI-INTERACTION-062). */
export function FastRow(props: {
  readonly option: Pick<ModelOptionRow, "fast" | "cost"> | undefined
  readonly on: boolean
  readonly waiting?: boolean
  readonly working?: boolean
  readonly onChange: (on: boolean) => void
}) {
  const detail = () => {
    const fast = props.option?.fast
    if (fast !== undefined) return fastOfferText({ fast, cost: props.option?.cost })
    return FAST_UNAVAILABLE
  }
  return (
    <div class="fast-row">
      <SettingRow label="Fast" detail={detail()}>
        <Show when={props.option?.fast !== undefined}>
          <SheetSwitch label="Fast" on={props.on} waiting={props.waiting === true} working={props.working} onChange={props.onChange} />
        </Show>
      </SettingRow>
    </div>
  )
}

/** Whether a chosen model has something to choose before it is saved: an effort, or Fast beside its one effort. */
export function offersEffortPage(option: ModelOptionRow, efforts: readonly unknown[]): boolean {
  return efforts.length > (option.fast === undefined ? 1 : 0)
}

/** The effort that a chosen model is saved with when it offers no page: its one effort. A model that takes none is saved
 *  with the role's own effort, which no label shows and which a later model uses again (PI-MODEL-044). */
export function effortWithoutPage(option: ModelOptionRow, efforts: readonly EffortOptionRow[]): EffortOptionRow["effort"] {
  const [only] = efforts
  return only === undefined ? option.effort : only.effort
}

/** The efforts of one chosen model, each working from its tap until its save answers, and the model's Fast switch
 *  under them. Picking an effort saves the model, the effort, and the switch together. `onChoose` gets a speed only
 *  after the person moved the switch, so a save that did not touch it keeps the speed the seat holds by then. */
export function EffortOptionList(props: {
  readonly option: ModelOptionRow
  readonly efforts: readonly EffortOptionRow[]
  /** The seat asks for Fast now. */
  readonly fast: boolean
  /** Names the seat that the rows are for, where it can change while they stay mounted. A moved switch counts
   *  only for the seat that it was moved for, so another seat starts from its own speed. */
  readonly target?: string | undefined
  /** The efforts of another seat stand in, so no control acts. */
  readonly waiting?: boolean
  readonly working: (effort: EffortOptionRow) => boolean
  readonly onChoose: (effort: EffortOptionRow, speed: RuntimeSaveModelEffortMutation["speed"]) => void
}) {
  const [moved, setMoved] = createSignal<{ readonly target: string | undefined; readonly on: boolean }>()
  const picked = () => { const last = moved(); return last?.target === props.target ? last?.on : undefined }
  const fast = () => picked() ?? props.fast
  const speed = () => {
    const on = picked()
    return on === undefined ? undefined : on ? "fast" : "standard"
  }
  const price = () => {
    const served = servedCost(props.option, fast())
    return served === undefined ? "Not stated" : `${formatTokenPrice(served.input)} in · ${pricesAfterInput(served)}`
  }
  return (
    <>
      <Key each={props.efforts} by="effort">
        {(effort) => (
          <SheetRow label={<>{effort().current === true ? "✓ " : ""}{effort().label}</>} disabled={props.waiting === true} working={props.working(effort())} onClick={() => props.onChoose(effort(), speed())} />
        )}
      </Key>
      <Show when={props.option.fast !== undefined || fast()}>
        <Show when={props.option.fast !== undefined}><div class="sheet-section">Speed · saved with the effort you pick</div></Show>
        <FastRow option={props.option} on={fast()} waiting={props.waiting === true} onChange={(on) => setMoved({ target: props.target, on })} />
        <Show when={props.option.providers.length > 0}>
          <SheetRow label="Providers" detail={<ModelOptionDetail providers={servedProviders(props.option, fast())} parts={[]} />} />
        </Show>
      </Show>
      <SheetRow label="Price" detail="Per million tokens" value={price()} />
    </>
  )
}
