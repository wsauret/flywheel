/** @jsxImportSource @opentui/solid */

import { type ScrollBoxRenderable, StyledText, fg as stFg, type TextRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { useTheme } from "@tui/context/theme"
import { useModalContentWidth } from "@tui/components/modal/modal-frame"
import { providerModelTargetId, type ProviderModelRow } from "../../../protocol/auth/provider-model-preference-protocol-types.js"
import { Button } from "../../components/controls/button.js"
import { ControlledTextField } from "../../components/controls/controlled-text-field.js"
import { AUTH_CONTROL_COPY } from "../../components/modal/modal-copy.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import { ModalSelect } from "../../components/modal/select/modal-select.js"
import { useKeyedListScroll } from "../../components/modal/scroll/use-keyed-list-scroll.js"
import type { TextEditorPresentation } from "../../terminal/keymap/text-entry.js"
import { displayWidth, truncateToWidth, useWrappedLineCount } from "../../terminal/text.js"
import { filterProviderModelRows, providerModelsCanDeselect, type AuthView } from "./auth-modal-options.js"
import { providerCatalogRequiresReconnect } from "../../../protocol/client/auth-login.js"

export function ModelAccountsView(props: { view: Extract<AuthView, { kind: "model-accounts" }>; maxHeight: number; onSelect: (index: number) => void }) {
  const { theme } = useTheme()
  const result = createMemo(() => {
    const rows = props.view.choices.map(({ target, label, detail }, rowIndex) => {
      const id = providerModelTargetId(target)
      return { kind: "option" as const, id, rowIndex, option: { id, value: id, title: detail ?? label, description: detail ? label : undefined } }
    })
    return { rows, totalMatches: rows.length, capped: false }
  })
  return <box flexDirection="column">
    <text fg={theme.textMuted}>{props.view.profileName ? `Profile: ${props.view.profileName}` : "Loading accounts..."}</text>
    <Show when={result().rows.length > 0} fallback={<>
      <Show when={props.view.profileId}>
        <text fg={theme.text}>Connect a model provider in Authentication.</text>
        <Button label="Open Authentication" hotkey="enter" focused onPress={() => props.onSelect(0)} />
      </Show>
      <ModalFooter rows={providerModelsFooterRows(props.view)} />
    </>}>
      <ModalSelect result={result()} theme={theme} cursor={props.view.cursor} listMaxHeight={props.maxHeight} onRowClick={props.onSelect} footerRows={providerModelsFooterRows(props.view)} />
    </Show>
  </box>
}

export function ProviderModelsView(props: { view: Extract<AuthView, { kind: "provider-models" }>; presentation: TextEditorPresentation; width: number; maxHeight: number; onSelect: (index: number) => void; onToggleAutoEnable: () => void; onRecheck: () => void }) {
  const { theme } = useTheme()
  const [scrollboxRef, setScrollboxRef] = createSignal<ScrollBoxRenderable>()
  const catalog = createMemo(() => props.view.rows)
  const query = createMemo(() => props.view.query)
  const rows = createMemo(() => filterProviderModelRows(catalog(), query()))
  const keys = createMemo(() => rows().map((row) => row.modelId))
  const wrappedLineCount = useWrappedLineCount()
  const contentWidth = useModalContentWidth()
  const account = () => [props.view.providerTitle, props.view.accountDetail].filter(Boolean).join(" · ")
  const profile = () => props.view.profileName ? `Profile: ${props.view.profileName}` : undefined
  // The status lines above the list come out of its height, so the footer
  // and the frame stay on screen (PI-INTERACTION-192).
  const policyLabel = () => {
    if (props.view.savingAutoEnable) return "Saving..."
    const marker = props.view.autoEnableNewModels ? "[x]" : "[ ]"
    const label = `${marker} Enable new models automatically · all logins`
    return displayWidth(label) + displayWidth(" ctrl+t") <= props.width ? label : `${marker} Auto-add · all logins`
  }
  const listHeight = createMemo(() => {
    const view = props.view
    const lines = (text: string | undefined) => text ? wrappedLineCount(text, contentWidth()) : 0
    const statusLines = (view.autoEnableNewModels === undefined ? 0 : 1) + lines(profile()) + lines(account()) + (view.loading ? 1 : 0) + lines(view.error) + lines(view.notice) + (view.recheckAvailable === true ? 2 : 0) + ((view.audit?.remaining ?? 0) > 0 ? 1 : 0)
      + (view.rows.length === 0 && (view.audit?.refused ?? 0) > 0 ? lines(NO_MODELS_AVAILABLE) + lines(RECHECK_TO_RETRY) : 0) + (providerCatalogRequiresReconnect(view.catalog) ? lines(RECONNECT_BEFORE_REQUESTS) : 0)
    return Math.max(1, props.maxHeight - statusLines)
  })
  useKeyedListScroll({ scrollbox: scrollboxRef, keys, cursor: () => props.view.cursor, anchor: () => props.view.cursor, height: listHeight })

  return (
    <box flexDirection="column">
      <Show when={profile()}>{(label) => <text fg={theme.textMuted}>{label()}</text>}</Show>
      <text fg={theme.text}>{account()}</text>
      <Show when={props.view.autoEnableNewModels !== undefined}>
        <Button label={policyLabel()} hotkey="ctrl+t" disabled={props.view.savingAutoEnable} onPress={props.onToggleAutoEnable} />
      </Show>
      <box paddingLeft={2} paddingRight={1}>
        <ControlledTextField presentation={props.presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} placeholder="Search models" width={props.width} textColor={theme.text} placeholderColor={theme.textMuted} />
      </box>
      <box height={1} />
      {props.view.loading ? <text fg={theme.textMuted}>Loading models...</text> : undefined}
      {props.view.error ? <text fg={theme.error}>{props.view.error}</text> : undefined}
      {props.view.notice ? <text fg={theme.warning}>{props.view.notice}</text> : undefined}
      <Show when={props.view.recheckAvailable === true}>
        <box marginBottom={1}><Button label={props.view.rechecking ? "Requesting recheck..." : "Recheck access"} hotkey="ctrl+r" disabled={props.view.rechecking === true} onPress={props.onRecheck} /></box>
      </Show>
      <Show when={(props.view.audit?.remaining ?? 0) > 0}>
        <text fg={theme.textMuted}>{props.view.audit?.remaining} access check{props.view.audit?.remaining === 1 ? "" : "s"} pending</text>
      </Show>
      <Show when={props.view.rows.length === 0 && (props.view.audit?.refused ?? 0) > 0}>
        <text fg={theme.textMuted}>{NO_MODELS_AVAILABLE}</text>
        <text fg={theme.textMuted}>{RECHECK_TO_RETRY}</text>
      </Show>
      <Show when={providerCatalogRequiresReconnect(props.view.catalog)}>
        <text fg={theme.warning}>{RECONNECT_BEFORE_REQUESTS}</text>
      </Show>
      <scrollbox ref={setScrollboxRef} maxHeight={listHeight()} scrollbarOptions={{ visible: false }}>
        <For each={keys()}>{(_key, index) => {
          // SAFETY: For owns an index into the keys derived from these same rows.
          const row = createMemo(() => rows()[index()]!)
          return <ProviderModelRowView row={row()} index={index()} cursor={props.view.cursor} width={props.width} onSelect={props.onSelect} />
        }}</For>
      </scrollbox>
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
  return providerModelsCanDeselect(view) ? [AUTH_CONTROL_COPY.modelSelection, AUTH_CONTROL_COPY.modelSelectionNavigation] : [AUTH_CONTROL_COPY.modelSelectionNavigation]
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
