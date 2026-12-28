/** @jsxImportSource @opentui/solid */
import { createMemo, createResource, createSignal, Index, onCleanup, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import type { ScrollBoxRenderable } from "@opentui/core"
import { readRetainedQuery, type QueryReading } from "../../../protocol/client/modules/retained-query.js"
import { generationSpeedLines, ownRequestLines, USAGE_SPEND_SURFACE, type UsageSessionStats, statsCosts, usageAmounts, USAGE_STATS_COMMAND_NAME } from "../../../protocol/modules/subscription-usage.js"
import { MONEY_SPENT, SUBSCRIPTION_VALUE, SUBSCRIPTION_VALUE_NOTE } from "../../../protocol/session/budget-protocol-types.js"
import { Button } from "../../components/controls/button.js"
import { ModalFrame } from "../../components/modal/modal-frame.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import { createModalScrollController } from "../../components/modal/scroll/modal-scroll-controller.js"
import type { ModalHandle } from "../../components/modal-stack.js"
import { useTheme } from "../../context/theme.js"
import { useModalDimensions } from "../../components/modal/use-modal-dimensions.js"
import type { TuiControllerHost } from "../../tui-module.js"
import { BOLD } from "../../terminal/text-attributes.js"
import { UsageTokenLines } from "./token-lines.js"

const STATS_CONTROLS = ["↑/↓ scroll · pgup/pgdn page · esc close"]

/** Owns refresh only for the open modal. Solid's resource discards results from
 * an old session key, while its latest reading remains visible during refresh. */
export function createStatsSurface(host: TuiControllerHost): () => void {
  const { theme } = useTheme()
  const [isOpen, setOpen] = createSignal(false)
  const sessionId = createMemo(() => isOpen() ? host.foregroundId() : undefined)
  const [modelsOpen, setModelsOpen] = createSignal(false)
  const [toolsOpen, setToolsOpen] = createSignal(false)
  const [stats, { refetch, mutate }] = createResource(sessionId, (id, { value }): Promise<QueryReading<UsageSessionStats>> =>
    readRetainedQuery(id, () => host.client.query({ type: "usage.stats", sessionId: id }), value))
  const reading = () => stats.latest?.key === sessionId() ? stats.latest : undefined
  const data = () => reading()?.value
  const generation = createMemo(() => {
    const value = data()
    return value ? generationSpeedLines(value.generation) : undefined
  })
  const ownRequests = createMemo(() => {
    const value = data()
    return value ? ownRequestLines(value) : undefined
  })
  const error = () => {
    const current = reading()
    if (!current?.error) return undefined
    const last = current.value ? ` · Last reading ${new Date(current.value.asOf).toLocaleTimeString()}` : ""
    return `Could not read stats: ${current.error}${last}`
  }
  const scroll = createModalScrollController()
  const overall = () => host.navigate.openSurface(USAGE_SPEND_SURFACE)
  let entry: ModalHandle | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  const refresh = () => { if (sessionId() && !stats.loading) void refetch() }
  const close = () => entry?.close()
  const costs = createMemo(() => {
    const value = data()
    return value && statsCosts(value)
  })
  const cleanup = () => {
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
    entry = undefined
    setOpen(false)
    mutate(undefined)
    scroll.detach()
  }
  onCleanup(() => { close(); cleanup() })

  function StatsModal() {
    const { modalWidth, listMaxHeight } = useModalDimensions(96, { maxHeight: Number.MAX_SAFE_INTEGER, footerRows: () => STATS_CONTROLS })
    const narrow = () => modalWidth() < 70
    return <ModalFrame title={USAGE_STATS_COMMAND_NAME} width={modalWidth()} onClose={close} gap={1}>
      <scrollbox ref={(element: ScrollBoxRenderable) => scroll.attach(element)} maxHeight={listMaxHeight() - (modalWidth() < 64 ? 2 : 0)} viewportCulling={true} contentOptions={{ minHeight: 0 }}>
        <box flexDirection="column" gap={1}>
          <Show when={sessionId()} fallback={<text fg={theme.textMuted}>Open a session to see its statistics.</text>}>
            <Show when={error()}>{(message) => <text fg={theme.warning}>{message()}</text>}</Show>
            <Show when={data()} fallback={<Show when={stats.loading}><text fg={theme.textMuted}>Loading statistics...</text></Show>}>{(value) => <box flexDirection="column" gap={1}>
              <Show when={costs()}>{(cost) => <box flexDirection="column">
                <text fg={theme.textMuted}>{cost().scope}</text>
                <Show when={!narrow()}><text fg={theme.textMuted}>{`${MONEY_SPENT.label.padStart(42)}  ${SUBSCRIPTION_VALUE.label}`}</text></Show>
                <Key each={cost().rows} by="label">{(row) => <text fg={theme.text} attributes={row().label === "Total" ? BOLD : undefined}>{narrow()
                  ? `${cost().rows.length > 1 ? `${row().label}\n  ` : ""}${MONEY_SPENT.label}  ${row().spent}\n${cost().rows.length > 1 ? "  " : ""}${SUBSCRIPTION_VALUE.label}  ${row().value}`
                  : `${row().label.padEnd(26)}${row().spent.padStart(16)}  ${row().value.padStart(18)}`}</text>}</Key>
                <text fg={theme.textMuted}>{SUBSCRIPTION_VALUE_NOTE}</text>
                <Show when={value().partial}><text fg={theme.warning}>Some usage is missing.</text></Show>
                <Show when={value().totals.priceUnavailable}><text fg={theme.warning}>Some prices are unavailable.</text></Show>
              </box>}</Show>
              <UsageTokenLines summary={value().totals} tools={value().tools} />
              <Show when={generation()}>{(speed) => <box flexDirection="column">
                <Show when={speed().rows.length} fallback={<text fg={theme.text}>Token speed  not measured</text>}>
                  <text fg={theme.text} attributes={BOLD}>Token speed</text>
                  <Key each={speed().rows} by="label">{(row) => <text fg={theme.text}>{`${row().label}\n${row().value}`}</text>}</Key>
                  <Index each={speed().coverageLines}>{(line) => <text fg={theme.textMuted}>{line()}</text>}</Index>
                  <text fg={theme.textMuted}>{speed().basisLine}</text>
                </Show>
              </box>}</Show>
              <Show when={ownRequests()}>{(own) => <box flexDirection="column">
                <text fg={theme.text} attributes={BOLD}>{own().heading}</text>
                <Key each={own().rows} by="purpose">{(row) => <text fg={theme.text}>{`${row().label}, ${row().value}`}</text>}</Key>
              </box>}</Show>
              <Show when={modelsOpen()}><Key each={value().models} by="model">{(model) => <box flexDirection="column">
                <text fg={theme.text} attributes={BOLD}>{model().model}</text>
                <text fg={theme.textMuted}>{`${MONEY_SPENT.label} ${usageAmounts(model()).spent} · ${SUBSCRIPTION_VALUE.label} ${usageAmounts(model()).value}`}</text>
                <Show when={model().priceUnavailable}><text fg={theme.warning}>Price unavailable</text></Show>
                <UsageTokenLines summary={model()} />
              </box>}</Key></Show>
              <Show when={toolsOpen()}><Key each={value().tools} by="name">{(tool) => <box flexDirection="column">
                <text fg={theme.text}>{`${tool().name}  ${tool().calls.toLocaleString("en-US")} calls · ${tool().errors.toLocaleString("en-US")} failed`}</text>
                <Show when={tool().blocked + tool().cancelled + tool().interrupted + tool().stopped > 0}><text fg={theme.textMuted}>{`${tool().blocked} blocked · ${tool().cancelled} cancelled · ${tool().interrupted} interrupted · ${tool().stopped} stopped`}</text></Show>
              </box>}</Key></Show>
            </box>}</Show>
          </Show>
        </box>
      </scrollbox>
      <box flexDirection="row" gap={1} flexWrap="wrap">
        <Show when={data()}>{(value) => <>
          <Button label={`Models (${value().models.length})`} hotkey="m" focused={modelsOpen()} onPress={() => setModelsOpen((open) => !open)} />
          <Button label={`Tools (${value().tools.length})`} hotkey="t" focused={toolsOpen()} onPress={() => setToolsOpen((open) => !open)} />
        </>}</Show>
        <Button label="All usage" hotkey="u" onPress={overall} />
        <Show when={error()}><Button label="Retry" hotkey="r" onPress={refresh} /></Show>
      </box>
      <ModalFooter rows={STATS_CONTROLS} align="left" />
    </ModalFrame>
  }
  return () => {
    close()
    setModelsOpen(false); setToolsOpen(false); scroll.reset()
    entry = host.modal.replace(() => <StatsModal />, { onClose: cleanup, onKey: (event) => {
      const key = event.name.toLowerCase()
      if (key === "escape") close()
      else if (key === "r") refresh()
      else if (key === "u") overall()
      else if (key === "m") setModelsOpen((open) => !open)
      else if (key === "t") setToolsOpen((open) => !open)
      else if (key === "up" || key === "k") scroll.scrollBy(-1)
      else if (key === "down" || key === "j") scroll.scrollBy(1)
      else if (key === "pageup" || key === "pagedown") scroll.pageBy(key === "pageup" ? -1 : 1)
      else return
      event.preventDefault?.()
    } })
    setOpen(true)
    timer = setInterval(refresh, 2_000)
  }
}
