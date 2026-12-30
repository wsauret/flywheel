/** @jsxImportSource @opentui/solid */
import { createMemo, createSignal, Index, onCleanup, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import type { ScrollBoxRenderable } from "@opentui/core"
import { currentOf, type Held, IDLE, isReading, shownOf, standsIn } from "../../../protocol/runtime/reading.js"
import { generationSpeedLines, ownRequestLines, USAGE_SPEND_SURFACE, type UsageStatsReading, statsCosts, statsOverview, usageAmounts, USAGE_STATS_COMMAND_NAME } from "../../../protocol/modules/subscription-usage.js"
import { MONEY_SPENT, SUBSCRIPTION_VALUE, SUBSCRIPTION_VALUE_NOTE } from "../../../protocol/session/budget-protocol-types.js"
import { Button } from "../../components/controls/button.js"
import { ModalFrame } from "../../components/modal/modal-frame.js"
import { ReadingView } from "../../components/modal/reading-view.js"
import { createReading } from "../../hooks/state/domains/create-reading.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import { createModalScrollController } from "../../components/modal/scroll/modal-scroll-controller.js"
import type { ModalHandle } from "../../components/modal-stack.js"
import { useTheme } from "../../context/theme.js"
import { useModalDimensions } from "../../components/modal/use-modal-dimensions.js"
import type { TuiControllerHost } from "../../tui-module.js"
import { BOLD } from "../../terminal/text-attributes.js"
import { UsageTokenLines } from "./token-lines.js"

const STATS_CONTROLS = ["↑/↓ scroll · pgup/pgdn page · esc close"]

/** Owns refresh only for the open modal. While the statistics of the session in front are on their way, the layout of
 *  the last ones stays and `masked` hides what they say, because a number, a name or a missing-data statement of
 *  another session reads as this one's. */
export function createStatsSurface(host: TuiControllerHost): () => void {
  const { theme } = useTheme()
  const [isOpen, setOpen] = createSignal(false)
  const sessionId = createMemo(() => isOpen() ? host.foregroundId() : undefined)
  const [modelsOpen, setModelsOpen] = createSignal(false)
  const [toolsOpen, setToolsOpen] = createSignal(false)
  const client = { query: host.client.query, onLane: host.onLane }
  const stats = createReading<UsageStatsReading>(client, () => {
    // oxlint-disable-next-line solid/reactivity -- boundary: a read asks for the session that its key names.
    const id = sessionId()
    return id === undefined ? undefined : { key: id, read: () => client.query({ type: "usage.stats", sessionId: id }) }
  })
  /** The session that the timer reads now. */
  const [polled, setPolled] = createSignal<string>()
  /** A read of the timer's own keeps what the frame says, so a mark never comes and goes with each one. */
  const reading = createMemo<Held<UsageStatsReading>>((previous) => {
    const next = stats.held()
    return polled() !== undefined && polled() === sessionId() && isReading(next) && !standsIn(next) && !standsIn(previous) ? previous : next
  }, IDLE)
  const overview = createMemo(() => {
    const value = shownOf(reading())
    return value && { ...statsOverview(value, "..."), costs: statsCosts(value) }
  })
  const data = () => overview()?.details
  /** `text` as it is, or without its letters and digits while another session's statistics stand in. Every text that
   *  depends on the session goes through here, and only labels that read the same for each session do not. Each
   *  character keeps its cell and every space and hyphen stays, so no line wraps in another place. */
  const masked = (text: string): string => standsIn(reading()) ? text.replace(/[\p{L}\p{N}]/gu, "·") : text
  /** Says that data is missing. The warning colour is a statement too, so it goes with the words. */
  const Warning = (props: { text: string }) => <text fg={standsIn(reading()) ? theme.textMuted : theme.warning}>{masked(props.text)}</text>
  const costLabel = (label: string): string => label === "Total" ? label : masked(label)
  const generation = createMemo(() => {
    const value = data()
    return value ? generationSpeedLines(value.generation) : undefined
  })
  const ownRequests = createMemo(() => {
    const value = data()
    return value ? ownRequestLines(value) : undefined
  })
  const scroll = createModalScrollController()
  const overall = () => host.navigate.openSurface(USAGE_SPEND_SURFACE)
  let entry: ModalHandle | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  const refresh = () => {
    setPolled(undefined)
    if (sessionId() !== undefined && !isReading(stats.held())) void stats.refresh()
  }
  const poll = async (): Promise<void> => {
    const id = sessionId()
    if (id === undefined || isReading(stats.held())) return
    setPolled(id)
    await stats.refresh()
    setPolled((current) => current === id ? undefined : current)
  }
  /** Opens or closes a list of the session in front. It waits while another session's statistics stand in. */
  const toggle = (set: typeof setModelsOpen) => { if (currentOf(reading()) && data()) set((open) => !open) }
  const close = () => entry?.close()
  const cleanup = () => {
    if (timer !== undefined) clearInterval(timer)
    timer = undefined
    entry = undefined
    setOpen(false)
    scroll.detach()
  }
  onCleanup(() => { close(); cleanup() })

  function StatsModal() {
    const { modalWidth, listMaxHeight } = useModalDimensions(96, { maxHeight: Number.MAX_SAFE_INTEGER, footerRows: () => STATS_CONTROLS })
    const narrow = () => modalWidth() < 70
    return <ModalFrame title={USAGE_STATS_COMMAND_NAME} width={modalWidth()} onClose={close} gap={1}>
      <scrollbox ref={(element: ScrollBoxRenderable) => scroll.attach(element)} maxHeight={listMaxHeight() - (modalWidth() < 64 ? 2 : 0)} viewportCulling={true} contentOptions={{ minHeight: 0 }}>
        <box flexDirection="column" gap={1}>
          <ReadingView of={reading()} what="statistics" idle={<text fg={theme.textMuted}>Open a session to see its statistics.</text>} retry={{ hotkey: "r", run: refresh }}>{() =>
            <box flexDirection="column" gap={1}>
              <Show when={overview()?.costs}>{(cost) => <box flexDirection="column">
                <text fg={theme.textMuted}>{masked(cost().scope)}</text>
                <Show when={cost().updating}><text fg={theme.textMuted}>Updating totals...</text></Show>
                <Show when={!narrow()}><text fg={theme.textMuted}>{`${MONEY_SPENT.label.padStart(42)}  ${SUBSCRIPTION_VALUE.label}`}</text></Show>
                <Key each={cost().rows} by="label">{(row) => <text fg={theme.text} attributes={row().label === "Total" ? BOLD : undefined}>{narrow()
                  ? `${cost().rows.length > 1 ? `${costLabel(row().label)}\n  ` : ""}${MONEY_SPENT.label}  ${masked(row().spent)}\n${cost().rows.length > 1 ? "  " : ""}${SUBSCRIPTION_VALUE.label}  ${masked(row().value)}`
                  : `${costLabel(row().label).padEnd(26)}${masked(row().spent).padStart(16)}  ${masked(row().value).padStart(18)}`}</text>}</Key>
                <text fg={theme.textMuted}>{SUBSCRIPTION_VALUE_NOTE}</text>
                <Show when={data()?.partial}><Warning text="Some usage is missing." /></Show>
                <Show when={overview()?.priceUnavailable}><Warning text="Some prices are unavailable." /></Show>
              </box>}</Show>
              <Show when={overview()?.pending}>{(line) => <text fg={theme.textMuted}>{masked(line())}</text>}</Show>
              <Show when={data()}>{(value) => <UsageTokenLines summary={value().totals} tools={value().tools} masked={masked} />}</Show>
              <Show when={generation()}>{(speed) => <box flexDirection="column">
                <Show when={speed().rows.length} fallback={<text fg={theme.text}>{`Token speed ${masked("not measured")}`}</text>}>
                  <text fg={theme.text} attributes={BOLD}>Token speed</text>
                  <Key each={speed().rows} by="label">{(row) => <text fg={theme.text}>{`${masked(row().label)}\n${masked(row().value)}`}</text>}</Key>
                  <Index each={speed().coverageLines}>{(line) => <text fg={theme.textMuted}>{masked(line())}</text>}</Index>
                  <text fg={theme.textMuted}>{speed().basisLine}</text>
                </Show>
              </box>}</Show>
              <Show when={ownRequests()}>{(own) => <box flexDirection="column">
                <text fg={theme.text} attributes={BOLD}>{own().heading}</text>
                <Key each={own().rows} by="purpose">{(row) => <text fg={theme.text}>{`${row().label}, ${masked(row().value)}`}</text>}</Key>
              </box>}</Show>
              <Show when={modelsOpen()}><Key each={data()?.models} by="model">{(model) => <box flexDirection="column">
                <text fg={theme.text} attributes={BOLD}>{masked(model().model)}</text>
                <text fg={theme.textMuted}>{`${MONEY_SPENT.label} ${masked(usageAmounts(model()).spent)} · ${SUBSCRIPTION_VALUE.label} ${masked(usageAmounts(model()).value)}`}</text>
                <Show when={model().priceUnavailable}><Warning text="Price unavailable" /></Show>
                <UsageTokenLines summary={model()} masked={masked} />
              </box>}</Key></Show>
              <Show when={toolsOpen()}><Key each={data()?.tools} by="name">{(tool) => <box flexDirection="column">
                <text fg={theme.text}>{masked(`${tool().name}  ${tool().calls.toLocaleString("en-US")} calls · ${tool().errors.toLocaleString("en-US")} failed`)}</text>
                <Show when={tool().blocked + tool().cancelled + tool().interrupted + tool().stopped > 0}><text fg={theme.textMuted}>{masked(`${tool().blocked} blocked · ${tool().cancelled} cancelled · ${tool().interrupted} interrupted · ${tool().stopped} stopped`)}</text></Show>
              </box>}</Key></Show>
            </box>
          }</ReadingView>
        </box>
      </scrollbox>
      <box flexDirection="row" gap={1} flexWrap="wrap">
        <Show when={data()}>{(value) => <>
          <Button label={`Models (${masked(`${value().models.length}`)})`} hotkey="m" focused={modelsOpen()} disabled={standsIn(reading())} onPress={() => toggle(setModelsOpen)} />
          <Button label={`Tools (${masked(`${value().tools.length}`)})`} hotkey="t" focused={toolsOpen()} disabled={standsIn(reading())} onPress={() => toggle(setToolsOpen)} />
        </>}</Show>
        <Button label="All usage" hotkey="u" onPress={overall} />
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
      else if (key === "m") toggle(setModelsOpen)
      else if (key === "t") toggle(setToolsOpen)
      else if (key === "up" || key === "k") scroll.scrollBy(-1)
      else if (key === "down" || key === "j") scroll.scrollBy(1)
      else if (key === "pageup" || key === "pagedown") scroll.pageBy(key === "pageup" ? -1 : 1)
      else return
      event.preventDefault?.()
    } })
    setOpen(true)
    timer = setInterval(() => { void poll() }, 2_000)
  }
}
