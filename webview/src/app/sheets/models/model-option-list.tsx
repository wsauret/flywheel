import { createSignal, For, Show, type Accessor } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import type { EffortOptionRow, ModelOptionRow, ModelTier, RuntimeSaveModelEffortMutation } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js"
import { fastOfferText, formatTokenPrice } from "../../../../../src/protocol/client/format.js"
import { ModelOptionDetail } from "./model-option-detail.js"
import { SettingRow, SheetSwitch } from "../controls.js"
import { SheetEmpty, SheetRow } from "../sheet.js"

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

/** The models that a seat can use, grouped by tier, each with its providers,
 *  its price, and why it cannot serve when it cannot. Every picker of the
 *  client lists a seat's models with it. */
export function ModelOptionList(props: {
  readonly options: readonly ModelOptionRow[]
  /** The seat asks for Fast, so each model that offers it shows its fast price. */
  readonly fast: boolean
  readonly working: (option: ModelOptionRow) => boolean
  readonly onChoose: (option: ModelOptionRow) => void
}) {
  const grouped = () => TIERS
    .map((group) => ({ ...group, options: props.options.filter((option) => (option.tier ?? undefined) === group.tier) }))
    .filter((group) => group.options.length > 0)
  const describe = (option: Accessor<ModelOptionRow>) => (
    <ModelOptionDetail
      providers={option().providers}
      parts={[option().inheritModel !== undefined ? `inherits ${option().inheritModel}` : undefined, option().roleDefault === true ? "role default" : undefined, option().reason]}
    />
  )
  const cost = (option: ModelOptionRow) => {
    const served = servedCost(option, props.fast)
    return served === undefined ? undefined : `${formatTokenPrice(served.input)}/M in`
  }
  return (
    <Show when={grouped().length > 0} fallback={<SheetEmpty>No models are available. Connect a provider first.</SheetEmpty>}>
      <Key each={grouped()} by={(group) => group.title}>
        {(group) => (
          <>
            <div class="sheet-section">{group().title}</div>
            <Key each={group().options} by={(option) => option.model}>
              {(option) => (
                <SheetRow
                  label={<>{option().current === true ? "✓ " : ""}{option().label}</>}
                  detail={describe(option)}
                  value={cost(option())}
                  tone={option().reason === undefined ? undefined : "warn"}
                  working={props.working(option())}
                  disabled={!option().selectable}
                  onClick={() => props.onChoose(option())}
                />
              )}
            </Key>
          </>
        )}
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
  readonly working?: boolean
  readonly onChange: (on: boolean) => void
}) {
  const detail = () => {
    const fast = props.option?.fast
    if (fast !== undefined) return fastOfferText({ fast, cost: props.option?.cost })
    return props.on ? "Your choice stays saved. This model answers at standard speed." : "This model answers at standard speed."
  }
  return (
    <div class="fast-row">
      <SettingRow label="Fast" detail={detail()}>
        <Show when={props.option?.fast !== undefined}>
          <SheetSwitch label="Fast" on={props.on} working={props.working} onChange={props.onChange} />
        </Show>
      </SettingRow>
    </div>
  )
}

/** Whether a chosen model has something to choose before it is saved: an effort, or Fast beside its one effort. */
export function offersEffortPage(option: ModelOptionRow, efforts: readonly EffortOptionRow[]): boolean {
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
  readonly working: (effort: EffortOptionRow) => boolean
  readonly onChoose: (effort: EffortOptionRow, speed: RuntimeSaveModelEffortMutation["speed"]) => void
}) {
  const [picked, setPicked] = createSignal<boolean>()
  const fast = () => picked() ?? props.fast
  const speed = () => {
    const on = picked()
    return on === undefined ? undefined : on ? "fast" : "standard"
  }
  const price = () => {
    const served = servedCost(props.option, fast())
    if (served === undefined) return "Not stated"
    const cached = served.cacheRead === undefined ? "" : ` · ${formatTokenPrice(served.cacheRead)} cached`
    return `${formatTokenPrice(served.input)} in${cached} · ${formatTokenPrice(served.output)} out`
  }
  return (
    <>
      <For each={props.efforts}>
        {(effort) => (
          <SheetRow label={<>{effort.current === true ? "✓ " : ""}{effort.label}</>} working={props.working(effort)} onClick={() => props.onChoose(effort, speed())} />
        )}
      </For>
      <Show when={props.option.fast !== undefined}>
        <div class="sheet-section">Speed · saved with the effort you pick</div>
        <FastRow option={props.option} on={fast()} onChange={setPicked} />
        <SheetRow label="Price" detail="Per million tokens" value={price()} />
      </Show>
    </>
  )
}
