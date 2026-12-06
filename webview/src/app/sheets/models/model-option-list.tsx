import { For, Show, type Accessor } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import type { EffortOptionRow, ModelOptionRow, ModelTier } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js"
import { ModelOptionDetail } from "./model-option-detail.js"
import { SheetEmpty, SheetRow } from "../sheet.js"

const TIERS: readonly { readonly tier: ModelTier | undefined; readonly title: string }[] = [
  { tier: "default", title: "Default" },
  { tier: "powerful", title: "Powerful" },
  { tier: "mid", title: "Mid" },
  { tier: "cheap", title: "Cheap" },
  { tier: undefined, title: "Other" },
]

/** The models that a seat can use, grouped by tier, each with its providers,
 *  its price, and why it cannot serve when it cannot. Every picker of the
 *  client lists a seat's models with it. */
export function ModelOptionList(props: {
  readonly options: readonly ModelOptionRow[]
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
  const cost = (option: ModelOptionRow) => (option.cost?.input === undefined ? undefined : `$${option.cost.input.toFixed(2)}/M in`)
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

/** The efforts of one chosen model, each working from its tap until its save answers. */
export function EffortOptionList(props: {
  readonly efforts: readonly EffortOptionRow[]
  readonly working: (effort: EffortOptionRow) => boolean
  readonly onChoose: (effort: EffortOptionRow) => void
}) {
  return (
    <For each={props.efforts}>
      {(effort) => (
        <SheetRow label={<>{effort.current === true ? "✓ " : ""}{effort.label}</>} working={props.working(effort)} onClick={() => props.onChoose(effort)} />
      )}
    </For>
  )
}
