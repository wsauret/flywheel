/** @jsxImportSource @opentui/solid */

import { type ScrollBoxRenderable, StyledText, fg as stFg, type TextRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, Index, Show } from "solid-js"
import { useTheme } from "@tui/context/theme"
import { useModalContentWidth } from "@tui/components/modal/modal-frame"
import { providerCatalogNeedsRetry, providerModelTargetId, type ProviderModelRow } from "../../../protocol/auth/provider-model-preference-protocol-types.js"
import { Button } from "../../components/controls/button.js"
import { ControlledTextField } from "../../components/controls/controlled-text-field.js"
import { AUTH_CONTROL_COPY } from "../../components/modal/modal-copy.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import { READING_RETRY_HOTKEY } from "../../components/modal/reading-retry.js"
import { ReadingView } from "../../components/modal/reading-view.js"
import { ModalSelect } from "../../components/modal/select/modal-select.js"
import { useKeyedListScroll } from "../../components/modal/scroll/use-keyed-list-scroll.js"
import type { TextEditorPresentation } from "../../terminal/keymap/text-entry.js"
import { displayWidth, truncateToWidth, useWrappedLineCount } from "../../terminal/text.js"
import { offersRetry, shownOf } from "../../../protocol/runtime/reading.js"
import { providerCatalogStatusText } from "./provider-catalog-text.js"
import { filterProviderModelRows, providerModelsCanDeselect, type AuthView } from "./auth-modal-options.js"
import { providerCatalogRequiresReconnect } from "../../../protocol/client/auth-login.js"

export function ModelAccountsView(props: { view: Extract<AuthView, { kind: "model-accounts" }>; cursor: number; navigationRevision: number | undefined; maxHeight: number; onSelect: (index: number) => void }) {
  const { theme } = useTheme()
  const result = createMemo(() => {
    const rows = props.view.choices.map(({ target, label, detail }, rowIndex) => {
      const id = providerModelTargetId(target)
      return { kind: "option" as const, id, rowIndex, option: { id, value: id, title: detail ?? label, description: detail ? label : undefined } }
    })
    return { rows, totalMatches: rows.length, capped: false }
  })
  return <box flexDirection="column">
    <text fg={theme.textMuted}>{props.view.profileName ? `Profile: ${props.view.profileName}` : " "}</text>
    <Show when={result().rows.length > 0} fallback={<>
      <Show when={props.view.profileId}>
        <text fg={theme.text}>Connect a model provider in Authentication.</text>
        <Button label="Open Authentication" hotkey="enter" focused onPress={() => props.onSelect(0)} />
      </Show>
      <ModalFooter rows={providerModelsFooterRows(props.view)} />
    </>}>
      <ModalSelect result={result()} theme={theme} cursor={props.cursor} navigationRevision={props.navigationRevision} listMaxHeight={props.maxHeight} onRowClick={props.onSelect} footerRows={providerModelsFooterRows(props.view)} />
    </Show>
  </box>
}

/** The controls keep their lines above the models, and everything that the list or a write says stands below them, so
 *  only the bottom edge of the list gives way (PI-INTERACTION-062). `height` is that of the whole view above its footer. */
export function ProviderModelsView(props: { view: Extract<AuthView, { kind: "provider-models" }>; cursor: number; navigationRevision: number | undefined; presentation: TextEditorPresentation; width: number; height: number; onSelect: (index: number) => void; onToggleAutoEnable: () => void; onRecheck: () => void; onRetry: () => void }) {
  const { theme } = useTheme()
  const [scrollboxRef, setScrollboxRef] = createSignal<ScrollBoxRenderable>()
  const models = createMemo(() => shownOf(props.view.models))
  const query = createMemo(() => props.view.query)
  const rows = createMemo(() => filterProviderModelRows(models()?.rows ?? [], query()))
  const keys = createMemo(() => rows().map((row) => row.modelId))
  const wrappedLineCount = useWrappedLineCount()
  const contentWidth = useModalContentWidth()
  const account = () => [props.view.providerTitle, props.view.accountDetail].filter(Boolean).join(" · ")
  const profile = () => props.view.profileName ? `Profile: ${props.view.profileName}` : " "
  const policyLabel = () => {
    const marker = models()?.autoEnableNewModels ? "[x]" : "[ ]"
    const label = `${marker} Enable new models automatically · all logins`
    return displayWidth(label) + displayWidth(" ctrl+t") <= props.width ? label : `${marker} Auto-add · all logins`
  }
  /** What stands below the models. The first line stays, blank while there is nothing to say. */
  const says = createMemo((): readonly { readonly text: string; readonly tone: "error" | "warning" | "textMuted" }[] => {
    const { error, notice } = props.view
    const shown = models()
    const remaining = shown?.audit?.remaining ?? 0
    const refused = shown?.rows.length === 0 && (shown.audit?.refused ?? 0) > 0
    const accessRefused = shown?.catalog.kind === "unavailable" && shown.catalog.reason === "unusable" && refused
    const catalog = shown?.rows.length === 0 && !accessRefused && providerCatalogNeedsRetry(shown.catalog) ? providerCatalogStatusText(shown.catalog) : undefined
    const lines = [
      ...[error, catalog].flatMap((text) => text === undefined ? [] : [{ text, tone: "error" as const }]),
      ...(notice === undefined ? [] : [{ text: notice, tone: "warning" as const }]),
      ...(remaining > 0 ? [{ text: `${remaining} access check${remaining === 1 ? "" : "s"} pending`, tone: "textMuted" as const }] : []),
      ...(refused ? [NO_MODELS_AVAILABLE, RECHECK_TO_RETRY].map((text) => ({ text, tone: "textMuted" as const })) : []),
      ...(shown !== undefined && providerCatalogRequiresReconnect(shown.catalog) ? [{ text: RECONNECT_BEFORE_REQUESTS, tone: "warning" as const }] : []),
    ]
    return lines.length > 0 ? lines : [{ text: " ", tone: "textMuted" }]
  })
  const rechecks = () => models()?.recheckAvailable === true
  const listHeight = createMemo(() => {
    const lines = (text: string) => wrappedLineCount(text, contentWidth())
    return Math.max(1, props.height - lines(profile()) - lines(account()) - 1 - says().reduce((total, { text }) => total + lines(text), 0) - (rechecks() ? 1 : 0))
  })
  useKeyedListScroll({ scrollbox: scrollboxRef, keys, cursor: () => props.cursor, anchor: () => props.cursor, height: listHeight, navigationRevision: () => props.navigationRevision })

  return (
    <box flexDirection="column">
      <text fg={theme.textMuted}>{profile()}</text>
      <text fg={theme.text}>{account()}</text>
      <box height={1}>
        <Show when={models()}><Button label={policyLabel()} hotkey="ctrl+t" disabled={props.view.savingAutoEnable} onPress={props.onToggleAutoEnable} /></Show>
      </box>
      <box paddingLeft={2} paddingRight={1}>
        <ControlledTextField presentation={props.presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} placeholder="Search models" width={props.width} textColor={theme.text} placeholderColor={theme.textMuted} />
      </box>
      <box height={1} />
      <box height={listHeight()} flexDirection="column" overflow="hidden">
        <ReadingView of={props.view.models} what="the models" retry={{ hotkey: READING_RETRY_HOTKEY, run: () => props.onRetry() }}>{() =>
          <scrollbox ref={setScrollboxRef} height={listHeight()} scrollbarOptions={{ visible: false }}>
            <For each={keys()}>{(_key, index) => {
              // SAFETY: For owns an index into the keys derived from these same rows.
              const row = createMemo(() => rows()[index()]!)
              return <ProviderModelRowView row={row()} index={index()} cursor={props.cursor} width={props.width} onSelect={props.onSelect} />
            }}</For>
          </scrollbox>}
        </ReadingView>
      </box>
      <Index each={says()}>{(line) => <text fg={theme[line().tone]} wrapMode="word">{line().text}</text>}</Index>
      {/* Retry has the key while the models offer it. */}
      <Show when={rechecks()}><Button label="Recheck access" hotkey={offersRetry(props.view.models) ? undefined : "ctrl+r"} disabled={props.view.rechecking === true} onPress={props.onRecheck} /></Show>
      <box paddingTop={1}><ModalFooter rows={providerModelsFooterRows(props.view)} /></box>
    </box>
  )
}

const NO_MODELS_AVAILABLE = "No models are currently available for this account."
const RECHECK_TO_RETRY = "Recheck access to try again."
const RECONNECT_BEFORE_REQUESTS = "Preferences can be saved. Reconnect before sending requests."

export function providerModelsFooterRows(view: AuthView): readonly string[] {
  if (view.kind === "model-accounts") return view.choices.length ? ["↑↓ navigate · enter choose", AUTH_CONTROL_COPY.navigation] : [AUTH_CONTROL_COPY.navigation]
  if (view.kind !== "provider-models") return []
  // The first line stays blank while the models cannot be changed, so the second one never moves.
  return [providerModelsCanDeselect(view) ? AUTH_CONTROL_COPY.modelSelection : "", AUTH_CONTROL_COPY.modelSelectionNavigation]
}

function ProviderModelRowView(props: { row: ProviderModelRow; index: number; cursor: number; width: number; onSelect: (index: number) => void }) {
  const { theme } = useTheme()
  const active = createMemo(() => props.cursor === props.index)
  const content = createMemo(() => {
    const cursor = active() ? "> " : "  "
    const marker = props.row.optInAvailable ? `${props.row.checked ? "[x]" : "[ ]"} ` : "    "
    const contentWidth = Math.max(0, props.width - displayWidth(cursor) - displayWidth(marker))
    const label = truncateToWidth(props.row.modelId, contentWidth)
    const reasonWidth = Math.max(0, contentWidth - displayWidth(label))
    const suffix = props.row.unavailableReason !== undefined ? " · Unavailable" : props.row.accessState === "pending" ? " · Access pending" : ""
    const detail = props.row.unavailableReason === undefined ? "" : ` · ${props.row.unavailableReason}`
    const detailWidth = reasonWidth - displayWidth(suffix)
    const renderedDetail = detail !== "" && detailWidth >= displayWidth(" · x...") ? truncateToWidth(detail, detailWidth) : ""
    const reason = suffix === "" || reasonWidth < displayWidth(suffix) ? "" : `${suffix}${renderedDetail}`
    return new StyledText([
      stFg(active() ? theme.primary : theme.textMuted)(cursor),
      stFg(props.row.optInAvailable ? theme.text : theme.textMuted)(`${marker}${label}`),
      ...(reason === "" ? [] : [stFg(theme.textMuted)(reason)]),
    ])
  })
  return <box selectable={false} backgroundColor={active() ? theme.backgroundElement : undefined} paddingLeft={2} paddingRight={1} onMouseDown={() => props.onSelect(props.index)}><text ref={(el: TextRenderable) => { createEffect(() => { el.content = content() }) }} overflow="hidden" wrapMode="none" /></box>
}
