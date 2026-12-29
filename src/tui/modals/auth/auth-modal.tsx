/** @jsxImportSource @opentui/solid */

import { Key } from "@solid-primitives/keyed"
import { type ScrollBoxRenderable, StyledText, bold as stBold, fg as stFg, link as stLink, type TextRenderable } from "@opentui/core"
import { useTheme } from "@tui/context/theme"
import type { TuiTheme } from "@tui/context/theme/tui-theme"
import { useModalDimensions } from "@tui/components/modal/use-modal-dimensions"
import { ModalFrame } from "@tui/components/modal/modal-frame"
import { ReadingNotice } from "@tui/components/modal/reading-view"
import { READING_RETRY_HOTKEY } from "@tui/components/modal/reading-retry"
import { IDLE, type Held } from "../../../protocol/client/runtime/reading/reading.js"
import { createEffect, createMemo, createSignal, For, Index, Match, on, onCleanup, Show, Switch, type Accessor } from "solid-js"
import { ControlledTextField } from "../../components/controls/controlled-text-field.js"
import type { TextEditorPresentation } from "../../terminal/keymap/text-entry.js"
import { authRowKey, type AuthRow, type AuthView, type DisconnectConfirmation, type ServerDialog } from "./auth-modal-options.js"
import type { RuntimeAuthLoginPrompt } from "../../../protocol/auth/auth-login-protocol-types.js"
import type { RuntimeAuthLoginQuestion } from "../../../protocol/auth/auth-status-protocol-types.js"
import { providerCatalogRequiresReconnect, REPLACING_FREE_PLAN } from "../../../protocol/client/auth-login.js"
import { accountReading, API_KEY_VARIABLE_NOTE, BROWSER_LOGIN_COPY, disconnectConsequence, LOGIN_QUESTION_COPY, PAID_USE_CONDITION, PAID_USE_MODE_LABELS, paidUseEvidence } from "../../../protocol/client/auth/provider-account-copy.js"
import type { ProviderCatalogDiscovery } from "../../../protocol/auth/provider-model-preference-protocol-types.js"
import { authStatusReading, type AuthStatusInput } from "../../../protocol/client/auth/auth-status-state.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import { AUTH_LIST_FOOTERS, listFooter } from "./auth-list-footer.js"
import { ModelAccountsView, ProviderModelsView, providerModelsFooterRows } from "./available-models.js"
import { MaskedLength } from "./masked-length.js"
import { ServerDialogView } from "./server-dialog.js"
import { SERVER_COPY, serverApiNote } from "../../../protocol/client/auth/server-copy.js"
import { Facts, Section, type Fact } from "../../components/modal/modal-section.js"
import { Button } from "../../components/controls/button.js"
import { AUTH_CONTROL_COPY, MODAL_FRAME_WIDTHS, SUBSCRIPTION_SPEND_CONSENT_COPY } from "../../components/modal/modal-copy.js"
import { CONSENT_ACTION_CURSOR, type SubscriptionSpendConsentControlState } from "./subscription-spend-consent-types.js"
import { paidUseQuestionFooterRows, paidUseQuestionLines, subscriptionSpendConsentDetail, subscriptionSpendFooterRows, subscriptionSpendWarnsPrepaid } from "./subscription-spend-consent-modal.js"
import { displayWidth, truncateToWidth } from "../../terminal/text.js"
import { providerCatalogStatusText } from "./provider-catalog-text.js"
import { useKeyedListScroll } from "../../components/modal/scroll/use-keyed-list-scroll.js"
import { BOLD } from "../../terminal/text-attributes.js"
import { KERNEL_COMMAND_NAMES } from "../../../protocol/commands/command-names.js"

function apiKeyPlaceholder(prefix: string | undefined): string {
  return prefix === undefined ? "API key" : `${prefix}....`
}

interface AuthModalProps {
  view: AuthView
  /** The auth behind the rows. The frame marks a newer one, and a failure states its reason with Retry. */
  auth?: Held<unknown>
  onRetryAuth?: () => void
  /** A Disconnect that waits on the person's answer, shown in place of the view. */
  disconnect?: DisconnectConfirmation | undefined
  /** A step of Add server or a server's remove question, shown in place of the view. */
  serverDialog?: ServerDialog | undefined
  onConfirmServerRemove?: () => void
  onLeaveServerDialog?: () => void
  profileAttemptPending?: boolean
  rows: AuthRow[]
  cursor: number
  inputPresentation: TextEditorPresentation
  consent?: Accessor<SubscriptionSpendConsentControlState>
  onSelect: (index: number) => void
  onSelectModel?: (index: number) => void
  onToggleAutoEnable?: () => void
  onRecheckModels?: () => void
  onClose: () => void
  onRenameBlur?: () => void
  onToggleConsent?: (envelopeId: string) => void
  onOpenModels?: () => void
  onToggleFreeRoutes?: () => void
  onContinueConsent?: () => void
  onConfirmDisconnect?: () => void
  onCancelDisconnect?: () => void
  onAnswerLoginQuestion: (login: boolean) => void
  onAnswerLoginConfirmation?: (replace: boolean) => void
}

export function AuthModal(props: AuthModalProps) {
  const { theme } = useTheme()
  // The footer rows of the views that hold a list. The provider list's
  // footer follows the cursor, so the list reserves its tallest variant.
  const footerRows = (): readonly string[] => providerModelsFooterRows(props.view)
  const footerVariants = () => props.view.kind === "list" ? AUTH_LIST_FOOTERS : []
  const { modalWidth, listMaxHeight, footerLines, termHeight } = useModalDimensions(MODAL_FRAME_WIDTHS.auth, { footerRows, footerVariants })

  // The paid-use question's prose can outgrow the screen, so its frame stops
  // at the screen edge and the prose gives up rows to its controls. Every
  // other view keeps its natural height, so its fields never shrink.
  return (
    <ModalFrame title={props.serverDialog !== undefined ? `${AUTH} › ${props.serverDialog.kind === "remove" ? "Remove server" : SERVER_COPY.action}` : props.disconnect === undefined ? viewTitle(props.view) : `${AUTH} › Disconnect`} width={modalWidth()} maxHeight={props.view.kind === "paid-use-question" && props.disconnect === undefined && props.serverDialog === undefined ? termHeight() : undefined} onClose={() => props.onClose()} onMouseDown={props.onRenameBlur}>
      <Show when={"ownerLabel" in props.view && props.view.ownerLabel} fallback={<Show when={props.view.kind === "list" && offersFirstProvider(props.rows)} fallback={<box height={1} flexShrink={0} />}><text fg={theme.text} flexShrink={0}>Connect a model provider to start.</text></Show>}>
        {(label) => <text fg={theme.textMuted} wrapMode="word">{label()}</text>}
      </Show>
      <ReadingNotice of={props.auth ?? IDLE} what="authentication" retry={{ hotkey: READING_RETRY_HOTKEY, run: () => props.onRetryAuth?.() }} />
      <Show when={props.serverDialog} fallback={<Show when={props.disconnect} fallback={<Switch>
        <Match when={props.view.kind === "login-question" ? props.view : undefined}>
          {(v) => <LoginQuestionView view={v()} onAnswer={props.onAnswerLoginQuestion} />}
        </Match>
        <Match when={props.view.kind === "login-confirmation" ? props.view : undefined}>
          {(v) => <LoginConfirmationView view={v()} onAnswer={props.onAnswerLoginConfirmation ?? (() => {})} />}
        </Match>
        <Match when={props.view.kind === "list"}>
          <ProviderList rows={props.rows} cursor={props.cursor} maxHeight={listMaxHeight()} rowWidth={modalWidth() - 9} onSelect={props.onSelect} />
          <box paddingTop={1}>
            <ModalFooter rows={listFooter(props.rows, props.cursor)} lines={footerLines()} />
          </box>
        </Match>
        <Match when={props.view.kind === "model-accounts" ? props.view : undefined}>
          {(v) => <ModelAccountsView view={v()} maxHeight={listMaxHeight()} onSelect={props.onSelectModel ?? (() => {})} />}
        </Match>
        <Match when={props.view.kind === "provider-models" ? props.view : undefined}>
          {(v) => <ProviderModelsView view={v()} presentation={props.inputPresentation} width={Math.max(1, modalWidth() - 10)} maxHeight={listMaxHeight()} onSelect={props.onSelectModel ?? (() => {})} onToggleAutoEnable={props.onToggleAutoEnable ?? (() => {})} onRecheck={props.onRecheckModels ?? (() => {})} />}
        </Match>
        <Match when={props.view.kind === "provider-settings" ? props.view : undefined}>
          {(v) => <ProviderSettingsView view={v()} consent={props.consent?.()} onOpenModels={props.onOpenModels ?? (() => {})} onToggleFreeRoutes={props.onToggleFreeRoutes ?? (() => {})} onToggle={props.onToggleConsent ?? (() => {})} />}
        </Match>
        <Match when={props.view.kind === "paid-use-question" ? props.view : undefined}>
          {(v) => <PaidUseQuestionView view={v()} consent={props.consent?.()} onToggle={props.onToggleConsent ?? (() => {})} onContinue={props.onContinueConsent ?? (() => {})} />}
        </Match>
        <Match when={props.view.kind === "api-key-input" ? props.view : undefined}>
          {(v) => <ApiKeyInputView presentation={props.inputPresentation} keyPrefix={v().keyPrefix} width={Math.max(1, modalWidth() - 10)} />}
        </Match>
        <Match when={props.view.kind === "login-prompt" ? props.view : undefined}>
          {(v) => <LoginPromptView presentation={props.inputPresentation} prompt={v().prompt} width={Math.max(1, modalWidth() - 10)} />}
        </Match>
        <Match when={props.view.kind === "rename-input" ? props.view : undefined}>
          {(v) => <RenameInputView presentation={props.inputPresentation} saving={v().saving} width={Math.max(1, modalWidth() - 10)} />}
        </Match>
        <Match when={props.view.kind === "profile-create-input" ? props.view : undefined}>
          {(v) => <ProfileInputView presentation={props.inputPresentation} error={v().error} saving={v().saving} width={Math.max(1, modalWidth() - 10)} />}
        </Match>
        <Match when={props.view.kind === "profile-rename-input" ? props.view : undefined}>
          {(v) => <ProfileInputView presentation={props.inputPresentation} renaming error={v().error} saving={v().saving} width={Math.max(1, modalWidth() - 10)} />}
        </Match>
        <Match when={props.view.kind === "profile-delete-confirmation" ? props.view : undefined}>
          {(v) => <ProfileDeleteConfirmationView view={v()} pending={props.profileAttemptPending === true} maxHeight={listMaxHeight()} />}
        </Match>
        <Match when={props.view.kind === "device-code" ? props.view : undefined}>
          {(v) => <DeviceCodeView userCode={v().userCode} url={v().url} question={v().question} />}
        </Match>
        <Match when={props.view.kind === "browser-auth" ? props.view : undefined}>
          {(v) => <BrowserAuthView view={v()} presentation={props.inputPresentation} width={Math.max(1, modalWidth() - 10)} />}
        </Match>
      </Switch>}>
        {(confirmation) => <DisconnectConfirmationView confirmation={confirmation()} onConfirm={props.onConfirmDisconnect ?? (() => {})} onCancel={props.onCancelDisconnect ?? (() => {})} />}
      </Show>}>
        {(dialog) => <ServerDialogView dialog={dialog()} presentation={props.inputPresentation} width={Math.max(1, modalWidth() - 10)} maxHeight={listMaxHeight()} onConfirmRemove={props.onConfirmServerRemove ?? (() => {})} onLeave={props.onLeaveServerDialog ?? (() => {})} />}
      </Show>
    </ModalFrame>
  )
}


function ProviderList(props: { rows: AuthRow[]; cursor: number; maxHeight: number; rowWidth: number; onSelect: (index: number) => void }) {
  const { theme } = useTheme()
  const [viewportWidth, setViewportWidth] = createSignal(0)
  const rowWidth = () => viewportWidth() ? viewportWidth() - 3 : props.rowWidth
  let scroll: ScrollBoxRenderable | undefined
  function revealSelection(): void {
    if (!scroll) return
    const cursor = props.cursor
    const children = scroll.getChildren()
    const selected = children[cursor]
    if (!selected) return
    let first = cursor
    while (first > 0 && (props.rows[first - 1]?.kind === "heading" || props.rows[first - 1]?.kind === "provider-group")) first--
    // SAFETY: Each AuthRow renders one child, and first is within the confirmed selected child's range.
    if (first < cursor) scroll.scrollChildIntoView(children[first]!.id)
    scroll.scrollChildIntoView(selected.id)
  }
  let revealTimer: ReturnType<typeof setTimeout> | undefined
  function revealAfterLayout(): void {
    clearTimeout(revealTimer)
    revealTimer = setTimeout(revealSelection, 0)
  }
  onCleanup(() => clearTimeout(revealTimer))
  createEffect(on(() => props.cursor, revealSelection))
  function rowOf<K extends AuthRow["kind"]>(row: AuthRow, kind: K): Extract<AuthRow, { kind: K }> | undefined {
    const matches = (candidate: AuthRow): candidate is Extract<AuthRow, { kind: K }> => candidate.kind === kind
    return matches(row) ? row : undefined
  }
  return (
    <scrollbox
      ref={(element: ScrollBoxRenderable) => { scroll = element }}
      maxHeight={props.maxHeight}
      viewportOptions={{ onSizeChange() { setViewportWidth(this.width) } }}
      verticalScrollbarOptions={{ trackOptions: { foregroundColor: theme.border, backgroundColor: theme.backgroundElement } }}
      onSizeChange={revealAfterLayout}
    >
      <Key each={props.rows} by={authRowKey}>
        {(row, index) => <Switch>
          <Match when={rowOf(row(), "profile")}>{item => <ProfileRow row={item()} index={index()} cursor={props.cursor} rowWidth={rowWidth()} onSelect={props.onSelect} />}</Match>
          <Match when={rowOf(row(), "file-attention")}>{item => <FileAttentionRow row={item()} />}</Match>
          <Match when={rowOf(row(), "heading")}>{item => <HeadingRow label={item().label} first={index() === 0} />}</Match>
          <Match when={rowOf(row(), "provider-group")}>{item => <ProviderGroupRow row={item()} />}</Match>
          <Match when={rowOf(row(), "provider")}>{item => <ProviderRow row={item()} index={index()} cursor={props.cursor} rowWidth={rowWidth()} onSelect={props.onSelect} />}</Match>
          <Match when={row().kind === "add-server"}><AddServerRow active={props.cursor === index()} onSelect={() => props.onSelect(index())} /></Match>
          <Match when={rowOf(row(), "account")}>{item => <AccountRow row={item()} index={index()} cursor={props.cursor} rowWidth={rowWidth()} onSelect={props.onSelect} />}</Match>
        </Switch>}
      </Key>
    </scrollbox>
  )
}

function FileAttentionRow(props: { row: Extract<AuthRow, { kind: "file-attention" }> }) {
  const { theme } = useTheme()
  return <box selectable={false} flexDirection="column" paddingLeft={3} paddingRight={1} paddingTop={1}>
    <text fg={theme.warning}>Authentication file needs attention</text>
    <text fg={theme.textMuted}>{props.row.attention.message}</text>
    <text fg={theme.text} selectable wrapMode="word">{props.row.attention.path}</text>
  </box>
}

function ProfileRow(props: { row: Extract<AuthRow, { kind: "profile" }>; index: number; cursor: number; rowWidth: number; onSelect: (index: number) => void }) {
  const { theme } = useTheme()
  const active = createMemo(() => props.cursor === props.index)
  const content = createMemo(() => profileRowContent(props.row, active(), theme, props.rowWidth))
  return <box selectable={false} backgroundColor={active() ? theme.backgroundElement : undefined} paddingLeft={2} paddingRight={1} onMouseDown={() => props.onSelect(props.index)}><text ref={(el: TextRenderable) => { createEffect(() => { el.content = content() }) }} overflow="hidden" wrapMode="none" /></box>
}

function HeadingRow(props: { label: string; first: boolean }) {
  const { theme } = useTheme()
  return (
    <box selectable={false} paddingLeft={2} paddingRight={1} paddingTop={props.first ? 0 : 1}>
      <text fg={theme.textMuted}>{props.label}</text>
    </box>
  )
}

function AddServerRow(props: { active: boolean; onSelect: () => void }) {
  const { theme } = useTheme()
  return <box selectable={false} backgroundColor={props.active ? theme.backgroundElement : undefined} paddingLeft={2} paddingRight={1} onMouseDown={() => props.onSelect()}>
    <text fg={props.active ? theme.primary : theme.textMuted} overflow="hidden" wrapMode="none">{`${props.active ? ">" : " "} + ${SERVER_COPY.action}`}</text>
  </box>
}

function ProviderGroupRow(props: { row: Extract<AuthRow, { kind: "provider-group" }> }) {
  const { theme } = useTheme()
  return <box selectable={false} paddingLeft={4} paddingRight={1}><text fg={theme.text}>{props.row.option.label}</text></box>
}

function ProviderRow(props: { row: Extract<AuthRow, { kind: "provider" }>; index: number; cursor: number; rowWidth: number; onSelect: (index: number) => void }) {
  const { theme } = useTheme()
  const active = createMemo(() => props.cursor === props.index)
  const content = createMemo(() => providerRowContent(props.row, active(), theme, props.rowWidth))

  return (
    <box selectable={false} backgroundColor={active() ? theme.backgroundElement : undefined} paddingLeft={2} paddingRight={1} onMouseDown={() => props.onSelect(props.index)}>
      <text ref={(el: TextRenderable) => { createEffect(() => { el.content = content() }) }} overflow="hidden" wrapMode="none" />
    </box>
  )
}

function rowStatus(row: Extract<AuthRow, { kind: "account" | "provider" }>, theme: TuiTheme, status: AuthStatusInput) {
  const { text, tone } = authStatusReading(status, row.capabilityAccount?.providerStatus)
  return {
    text: row.saving ? "Saving..." : text,
    color: tone === "healthy" ? theme.success : tone === "warning" ? theme.warning : theme.textMuted,
  }
}

function AccountRow(props: { row: Extract<AuthRow, { kind: "account" }>; index: number; cursor: number; rowWidth: number; onSelect: (index: number) => void }) {
  const { theme } = useTheme()
  const active = createMemo(() => props.cursor === props.index)
  const content = createMemo(() => {
    const reading = accountReading(props.row.option, props.row.account)
    const { text: status, color: statusColor } = rowStatus(props.row, theme, reading.status)
    const label = truncateToWidth(`  └ ${reading.title}`, Math.max(0, props.rowWidth - displayWidth(status) - 2))
    const pad = Math.max(1, props.rowWidth - displayWidth(label) - displayWidth(status) - 1)
    return new StyledText([stFg(active() ? theme.primary : theme.textMuted)(active() ? ">" : " "), stFg(theme.text)(label), stFg(theme.text)(" ".repeat(pad)), stFg(statusColor)(status)])
  })
  return <box selectable={false} backgroundColor={active() ? theme.backgroundElement : undefined} paddingLeft={2} paddingRight={1} onMouseDown={() => props.onSelect(props.index)}><text ref={(el: TextRenderable) => { createEffect(() => { el.content = content() }) }} overflow="hidden" wrapMode="none" /></box>
}

function providerRowContent(row: Extract<AuthRow, { kind: "provider" }>, active: boolean, theme: TuiTheme, rowWidth: number): StyledText {
  const cursor = active ? ">" : " "
  const rawLabel = ` ${row.option.label}`
  const account = row.option.accounts[0]
  const { text: statusDisplay, color: statusColor } = row.add ? { text: "", color: theme.textMuted }
    : rowStatus(row, theme, account ? accountReading(row.option, account).status : row.option)
  const labelSpace = Math.max(0, rowWidth - displayWidth(cursor) - displayWidth(statusDisplay) - 1)
  const purpose = row.option.group === "web" ? "Search" : serverApiNote(row.option.server)
  // Settings also name the server API. Only the list distinguishes a search key from a model key.
  const note = purpose !== undefined && displayWidth(`${rawLabel} · ${purpose}`) <= labelSpace ? ` · ${purpose}`
    : row.option.group === "web" && labelSpace >= displayWidth(" ... Search") ? " Search" : ""
  const label = truncateToWidth(rawLabel, labelSpace - displayWidth(note))
  const pad = Math.max(1, rowWidth - displayWidth(cursor) - displayWidth(label) - displayWidth(note) - displayWidth(statusDisplay))

  return new StyledText([
    stFg(active ? theme.primary : theme.textMuted)(cursor),
    stFg(theme.text)(label),
    stFg(theme.textMuted)(note),
    stFg(theme.text)(" ".repeat(pad)),
    stFg(statusColor)(statusDisplay),
  ])
}

function profileRowContent(row: Extract<AuthRow, { kind: "profile" }>, active: boolean, theme: TuiTheme, rowWidth: number): StyledText {
  const cursor = active ? ">" : " "
  const environment = row.profile.source === "environment" ? " (environment)" : ""
  const label = ` Profile: ${row.profile.displayName}${environment}`
  const detail = row.saving ? "Saving..." : `${row.position}/${row.total} · ${row.scopeLabel}${row.pending ? " · pending" : ""}`
  const pad = Math.max(1, rowWidth - cursor.length - label.length - detail.length)
  return new StyledText([stFg(active ? theme.primary : theme.textMuted)(cursor), stFg(theme.text)(label), stFg(theme.textMuted)(" ".repeat(pad)), stFg(row.pending ? theme.warning : theme.textMuted)(detail)])
}

type SettingsCapability = NonNullable<Extract<Extract<AuthView, { kind: "provider-settings" }>["target"], { kind: "account" }>["capability"]>

/** What the catalog discovery says about the models this credential can reach, in words. */
function catalogText(catalog: ProviderCatalogDiscovery | undefined): Fact | undefined {
  if (catalog === undefined) return undefined
  const value = providerCatalogStatusText(catalog)
  return value === undefined ? undefined : { label: "Catalog", value, tone: catalog.kind === "unavailable" || catalog.liveOutcome !== "valid" ? "warning" : "muted" }
}
function connectionFact(status: AuthStatusInput, usage?: SettingsCapability["providerStatus"]): Fact {
  const { text, tone } = authStatusReading(status, usage)
  const reconnect = status.attention === undefined && (status.expired || status.source === "invalid" || providerCatalogRequiresReconnect(status.catalog))
  return { label: "Status", value: reconnect ? `${text} · reconnect to continue` : text, tone: tone === "healthy" ? "success" : tone }
}

function ProviderSettingsView(props: { view: Extract<AuthView, { kind: "provider-settings" }>; consent?: SubscriptionSpendConsentControlState; onOpenModels: () => void; onToggleFreeRoutes: () => void; onToggle: (envelopeId: string) => void }) {
  const { theme } = useTheme()
  const accountTarget = () => props.view.target.kind === "account" ? props.view.target : undefined
  const capability = () => accountTarget()?.capability
  const detail = () => { const current = capability(); return current === undefined ? undefined : subscriptionSpendConsentDetail(props.consent, current) }
  // The Available models button is the one stop before the paid-use rows, so it carries focus while the consent cursor sits above them.
  const modelsFocused = () => props.view.option.modelSelectionAvailable && accountTarget() !== undefined && (detail() === undefined || detail()?.cursor === CONSENT_ACTION_CURSOR)
  const facts = (): Fact[] => {
    const target = accountTarget()
    const cap = capability()
    const rows: (Fact | undefined)[] = [
      connectionFact(target ? accountReading(props.view.option, target.account).status : props.view.option, cap?.providerStatus),
      ...[props.view.option.attention, target?.account.attention].map((attention) => attention === undefined ? undefined : { label: "Attention", value: attention.message, tone: "warning" as const, wrap: true }),
      props.view.attentionPath === undefined ? undefined : { label: "Authentication file", value: props.view.attentionPath, wrap: true },
    ]
    if (target === undefined) {
      const api = serverApiNote(props.view.option.server)
      rows.push(api === undefined ? undefined : { label: "API", value: api }, props.view.option.keyHint === undefined ? undefined : { label: "API key", value: props.view.option.keyHint })
    } else {
      rows.push(target.account.source === "stored_key" ? { label: "API key", value: target.account.identity } : { label: "Account", value: target.account.identity })
      if (target.account.label !== undefined && target.account.label !== "") rows.push({ label: "Label", value: target.account.label })
      if (target.account.enterpriseDomain !== undefined) rows.push({ label: "Enterprise", value: target.account.enterpriseDomain })
      const plan = [cap?.plan ?? target.account.plan, cap?.tier].filter((value): value is string => value !== undefined && value.length > 0).join(" · ")
      if (plan !== "") rows.push({ label: "Plan", value: plan })
    }
    rows.push(catalogText(target?.account.catalog ?? props.view.option.catalog))
    return rows.filter((row): row is Fact => row !== undefined)
  }
  // The Available models button names its own key, so the footer lists only the actions without a button.
  const footer = () => {
    const rows = accountTarget() !== undefined ? subscriptionSpendFooterRows(detail(), capability()?.billingUrl !== undefined)
      : props.view.option.loginMethod === "none" ? [AUTH_CONTROL_COPY.keylessProviderSettingsActions] : props.view.option.loginMethod === "api-key" ? [AUTH_CONTROL_COPY.replaceKeyActions] : [AUTH_CONTROL_COPY.providerSettingsActions]
    return props.view.freeRoutes === undefined ? rows : [`f free routes · ${rows[0]}`, ...rows.slice(1)]
  }
  return <box flexDirection="column">
    <Section title="Account" first><Facts rows={facts()} /></Section>
    <Show when={capability()}>{(cap) => <PaidUse title="Paid use in Flywheel" capability={cap()} detail={detail()} onToggle={props.onToggle} />}</Show>
    <Show when={props.view.freeRoutes}>{(freeRoutes) => <Section title="Routing">
      <box onMouseDown={() => { if (!freeRoutes().changing) props.onToggleFreeRoutes() }}>
        <text fg={freeRoutes().changing ? theme.textMuted : freeRoutes().enabled ? theme.success : theme.text}>{`  [${freeRoutes().enabled ? "x" : " "}] Include and prefer free routes${freeRoutes().changing ? " · Saving..." : ""}`}</text>
      </box>
      <Show when={freeRoutes().feedback}>{(feedback) => <text fg={theme.warning}>{feedback()}</text>}</Show>
    </Section>}</Show>
    <Show when={props.view.option.modelSelectionAvailable}><box marginTop={1}><Button label={KERNEL_COMMAND_NAMES.available} hotkey="enter" focused={modelsFocused()} onPress={props.onOpenModels} /></box></Show>
    <box marginTop={1}><ModalFooter rows={footer()} align="left" /></box>
  </box>
}

/** The paid-use question (PI-MODEL-018): why it is asked, one checkbox per
 *  paid mode, and Continue. Escape answers it too, so the frame never locks. */
function PaidUseQuestionView(props: { view: Extract<AuthView, { kind: "paid-use-question" }>; consent?: SubscriptionSpendConsentControlState; onToggle: (envelopeId: string) => void; onContinue: () => void }) {
  const { theme } = useTheme()
  const detail = () => subscriptionSpendConsentDetail(props.consent, props.view.capability)
  const continueFocused = () => detail()?.cursor === CONSENT_ACTION_CURSOR
  // The question's prose scrolls when the screen is short; the paid modes,
  // Continue, and the footer keep their rows.
  return <box flexDirection="column" flexShrink={1} minHeight={0}>
    <scrollbox flexShrink={1} minHeight={1} scrollbarOptions={{ visible: false }}>
      <box flexDirection="column" gap={1}>
        <For each={paidUseQuestionLines(props.view.option.label, props.view.account.identity, props.view.capability)}>{(line) => <text fg={theme.text} wrapMode="word">{line}</text>}</For>
      </box>
    </scrollbox>
    <box flexShrink={0}><PaidUse title={SUBSCRIPTION_SPEND_CONSENT_COPY.questionTitle} capability={props.view.capability} detail={detail()} onToggle={props.onToggle} /></box>
    <box marginTop={1} flexShrink={0}><Button label="Continue" hotkey="enter" focused={continueFocused()} onPress={props.onContinue} /></box>
    <box marginTop={1} flexShrink={0}><ModalFooter rows={paidUseQuestionFooterRows(props.view.capability.billingUrl !== undefined)} align="left" /></box>
  </box>
}

/** Each supported paid mode has a consent checkbox; usage evidence is information only. */
function PaidUse(props: { title: string; capability: SettingsCapability; detail: ReturnType<typeof subscriptionSpendConsentDetail>; onToggle: (envelopeId: string) => void }) {
  const { theme } = useTheme()
  const modes = () => props.detail?.consent.accounts[0]?.modes ?? props.capability.modes
  const label = (mode: SettingsCapability["modes"][number]) => PAID_USE_MODE_LABELS[mode.mode]
  const width = () => Math.max(...modes().map((mode) => label(mode).length))
  return <Section title={props.title}>
    <text fg={theme.textMuted}>{`  ${PAID_USE_CONDITION}:`}</text>
    <Index each={modes()}>{(mode, index) => {
      const reading = () => paidUseEvidence(mode().evidence)
      const checked = () => mode().decision === "accepted"
      const focused = () => props.detail?.cursor === index
      const saving = () => props.detail?.savingEnvelopeIds.includes(mode().envelopeId) === true
      const onToggle = () => props.onToggle(mode().envelopeId)
      return <box backgroundColor={focused() ? theme.backgroundElement : undefined} onMouseDown={props.detail === undefined ? undefined : onToggle}>
        <text fg={props.detail === undefined || saving() ? theme.textMuted : checked() ? theme.success : theme.text}>{props.detail === undefined
          ? `  ${label(mode())}  ${[checked() ? "On" : "Off", reading().status].filter(Boolean).join(" · ")}`
          : `${focused() ? ">" : " "} [${checked() ? "x" : " "}] ${label(mode()).padEnd(width())}  ${saving() ? "Saving..." : reading().status}`}</text>
        <Show when={reading().details.length > 0}><text fg={theme.textMuted}>{`${props.detail === undefined ? "  " : "      "}${reading().details.join(" · ")}`}</text></Show>
      </box>
    }}</Index>
    <Show when={subscriptionSpendWarnsPrepaid(props.detail, props.capability)}><text fg={theme.warning}>{SUBSCRIPTION_SPEND_CONSENT_COPY.prepaidWarning}</text></Show>
    <Show when={props.capability.billingUrl}>{(url) => <Facts rows={[{ label: "Billing", value: url(), tone: "muted" }]} />}</Show>
    <Show when={props.detail?.feedback}>{(feedback) => <text fg={theme.warning}>{feedback()}</text>}</Show>
  </Section>
}

function ApiKeyInputView(props: { presentation: TextEditorPresentation; keyPrefix: string | undefined; width: number }) {
  const { theme } = useTheme()
  const placeholder = createMemo(() => apiKeyPlaceholder(props.keyPrefix))

  return (
    <box flexDirection="column" gap={1}>
      <text fg={theme.textMuted} overflow="hidden" wrapMode="none">Paste the API key:</text>
      <box border={["top", "bottom", "left", "right"]} borderStyle="rounded" borderColor={theme.primary} paddingLeft={1} paddingRight={1}>
        <ControlledTextField presentation={props.presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} placeholder={placeholder()} width={props.width} textColor={theme.text} placeholderColor={theme.textMuted} />
      </box>
      <text fg={theme.textMuted} wrapMode="word">{API_KEY_VARIABLE_NOTE}</text>
      <ModalFooter rows={[AUTH_CONTROL_COPY.save]} align="left" />
    </box>
  )
}

function RenameInputView(props: { presentation: TextEditorPresentation; width: number; saving?: boolean }) {
  const { theme } = useTheme()
  return <box flexDirection="column" gap={1}>
    <text fg={theme.textMuted}>Name: (leave blank to clear)</text>
    <box border={["top", "bottom", "left", "right"]} borderStyle="rounded" borderColor={theme.primary} paddingLeft={1} paddingRight={1} onMouseDown={(event) => event.stopPropagation()}><ControlledTextField presentation={props.presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} width={props.width} textColor={theme.text} /></box>
    <ModalFooter rows={[props.saving ? "Saving..." : AUTH_CONTROL_COPY.done]} align="left" />
  </box>
}

function ProfileInputView(props: { presentation: TextEditorPresentation; width: number; renaming?: boolean; error?: string; saving?: boolean }) {
  const { theme } = useTheme()
  return <box flexDirection="column" gap={1}>
    <text fg={theme.textMuted}>Name:</text>
    <box border={["top", "bottom", "left", "right"]} borderStyle="rounded" borderColor={theme.primary} paddingLeft={1} paddingRight={1} onMouseDown={(event) => event.stopPropagation()}><ControlledTextField presentation={props.presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} width={props.width} textColor={theme.text} /></box>
    <Show when={props.error}>{(error) => <text fg={theme.error}>{error()}</text>}</Show>
    <ModalFooter rows={[props.saving ? "Saving..." : props.renaming ? AUTH_CONTROL_COPY.done : AUTH_CONTROL_COPY.save]} align="left" />
  </box>
}

function ProfileDeleteConfirmationView(props: { view: Extract<AuthView, { kind: "profile-delete-confirmation" }>; pending: boolean; maxHeight: number }) {
  const { theme } = useTheme()
  const [scroll, setScroll] = createSignal<ScrollBoxRenderable>()
  const candidates = () => props.view.preview?.kind === "choose" ? props.view.preview.candidates : []
  const cursor = () => candidates().findIndex((candidate) => candidate.id === props.view.successorId)
  const height = () => Math.min(candidates().length, Math.max(1, props.maxHeight - 8))
  const deleting = () => props.view.phase === "ready" && props.pending
  const disabled = () => props.view.phase === "loading" || (props.view.preview?.kind === "choose" && props.view.successorId === undefined)
  useKeyedListScroll({ scrollbox: scroll, keys: () => candidates().map((candidate) => candidate.id), cursor, anchor: cursor, height })
  return (
    <box flexDirection="column" gap={1}>
      <text fg={theme.text} wrapMode="word">Delete {props.view.label}? {props.view.preview?.kind === "automatic" ? `Sessions will move to ${props.view.preview.successor.displayName}. ` : props.view.preview?.kind === "fresh-default" ? "A fresh Default will be created. Sessions will move to it. " : ""}Credentials and profile settings will be removed.</text>
      <Show when={props.view.phase === "loading"}><text fg={theme.textMuted}>Loading deletion preview...</text></Show>
      <Show when={props.view.error}><text fg={theme.error} wrapMode="word">{props.view.error}</text></Show>
      <Show when={props.view.preview?.kind === "choose" ? props.view.preview : undefined}>{(preview) => <>
        <text fg={theme.textMuted}>Move sessions to (required, Up/Down to choose)</text>
        <scrollbox ref={setScroll} height={height()} scrollbarOptions={{ visible: false }}>
          <For each={preview().candidates}>{(candidate) => <text fg={candidate.id === props.view.successorId ? theme.primary : theme.text} wrapMode="none" overflow="hidden">{candidate.id === props.view.successorId ? "> " : "  "}{candidate.displayName}</text>}</For>
        </scrollbox>
      </>}</Show>
      <Show when={!deleting()} fallback={<text fg={theme.textMuted}>Deleting...</text>}>
        <box flexDirection="row" gap={2}>
          <text fg={disabled() ? theme.textMuted : props.view.choice === "confirm" ? theme.primary : theme.text}>{props.view.choice === "confirm" ? "> " : "  "}{props.view.phase === "preview-error" ? "Retry" : "Delete"}{disabled() ? " (disabled)" : ""}</text>
          <text fg={props.view.choice === "cancel" ? theme.primary : theme.text}>{props.view.choice === "cancel" ? "> " : "  "}Cancel</text>
        </box>
        <ModalFooter rows={[AUTH_CONTROL_COPY.confirmation]} align="left" />
      </Show>
    </box>
  )
}

function LoginQuestionView(props: { view: Extract<AuthView, { kind: "login-question" }>; onAnswer: (login: boolean) => void }) {
  const { theme } = useTheme()
  return <box flexDirection="column" gap={1}>
    <text fg={theme.text} wrapMode="word">{LOGIN_QUESTION_COPY.detail(props.view.question)}</text>
    <Show when={!props.view.submitting} fallback={<><text fg={theme.textMuted}>{LOGIN_QUESTION_COPY.starting}</text><ModalFooter rows={[LOGIN_QUESTION_COPY.cancelHint]} /></>}>
      <box flexDirection="row" gap={1}>
        <Button label={LOGIN_QUESTION_COPY.confirm} focused={props.view.choice === "login"} onPress={() => props.onAnswer(true)} />
        <Button label={LOGIN_QUESTION_COPY.decline} focused={props.view.choice === "decline"} onPress={() => props.onAnswer(false)} />
      </box>
      <ModalFooter rows={["←/→/tab choose", "enter answer", "esc end waiting runs"]} />
    </Show>
  </box>
}

/** The runtime's question before a new paid account replaces the free-plan accounts of its provider. */
function LoginConfirmationView(props: { view: Extract<AuthView, { kind: "login-confirmation" }>; onAnswer: (replace: boolean) => void }) {
  const { theme } = useTheme()
  return <box flexDirection="column" gap={1}>
    <text fg={theme.text} wrapMode="word">{props.view.message}</text>
    <Show when={!props.view.submitting} fallback={<><text fg={theme.textMuted}>{REPLACING_FREE_PLAN}</text><ModalFooter rows={["esc close"]} /></>}>
      <box flexDirection="row" gap={1}>
        <Button label="Replace" focused={props.view.choice === "replace"} onPress={() => props.onAnswer(true)} />
        <Button label="Keep free account" focused={props.view.choice === "keep"} onPress={() => props.onAnswer(false)} />
      </box>
      <ModalFooter rows={["←/→/tab choose", "enter answer", "esc keep free account"]} />
    </Show>
  </box>
}

/** The web client's Disconnect question in the terminal: the same title and the same consequence, from the shared
 *  copy, with the actions as buttons that name their keys. */
function DisconnectConfirmationView(props: { confirmation: DisconnectConfirmation; onConfirm: () => void; onCancel: () => void }) {
  const { theme } = useTheme()
  const reading = () => props.confirmation.account === undefined ? undefined : accountReading(props.confirmation.option, props.confirmation.account)
  const label = () => reading()?.title ?? props.confirmation.option.label
  return (
    <box flexDirection="column" gap={1}>
      <text fg={theme.warning} attributes={BOLD} wrapMode="word">{`Disconnect ${label()}?`}</text>
      <text fg={theme.text} wrapMode="word">{reading()?.disconnect ?? disconnectConsequence(props.confirmation.option)}</text>
      <box flexDirection="row" gap={1}>
        <Button label="Disconnect" hotkey="y" onPress={props.onConfirm} />
        <Button label="Cancel" hotkey="esc" muted onPress={props.onCancel} />
      </box>
    </box>
  )
}

function LoginPromptView(props: { presentation: TextEditorPresentation; prompt: RuntimeAuthLoginPrompt; width: number }) {
  const { theme } = useTheme()
  return (
    <box flexDirection="column" gap={1}>
      <text fg={theme.textMuted}>{`${props.prompt.message}:`}</text>
      <box border={["top", "bottom", "left", "right"]} borderStyle="rounded" borderColor={theme.primary} paddingLeft={1} paddingRight={1}>
        <ControlledTextField presentation={props.presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} placeholder={props.prompt.placeholder ?? ""} width={props.width} textColor={theme.text} placeholderColor={theme.textMuted} />
      </box>
      <ModalFooter rows={[AUTH_CONTROL_COPY.continue]} align="left" />
    </box>
  )
}

function DeviceCodeView(props: { userCode?: string | undefined; url: string; question?: RuntimeAuthLoginQuestion | undefined }) {
  const { theme } = useTheme()

  return (
    <box flexDirection="column" gap={1}>
      <Show when={props.question}>{(question) => <text fg={theme.textMuted} wrapMode="word">{LOGIN_QUESTION_COPY.lead(question())}</text>}</Show>
      <text ref={(el: TextRenderable) => { createEffect(() => { el.content = new StyledText([stLink(props.url)(stFg(theme.primary)(props.url))]) }) }} wrapMode="char" />
      <Show when={props.userCode}>
        {(code) => <text ref={(el: TextRenderable) => { createEffect(() => { el.content = new StyledText([stFg(theme.textMuted)("Enter code: "), stBold(stFg(theme.text)(code()))]) }) }} />}
      </Show>
      <text fg={theme.textMuted}>Waiting for authorization...</text>
      <ModalFooter rows={[props.question ? `${props.userCode === undefined ? "" : "c copy code · "}${LOGIN_QUESTION_COPY.cancelHint}` : props.userCode === undefined ? AUTH_CONTROL_COPY.browser : AUTH_CONTROL_COPY.deviceCode]} align="left" />
    </box>
  )
}

/** The provider's page wraps in full, so a person can open it from any terminal width, and the field takes the code
 *  or address that the page shows, or a login token where the login takes one. */
function BrowserAuthView(props: { view: Extract<AuthView, { kind: "browser-auth" }>; presentation: TextEditorPresentation; width: number }) {
  const { theme } = useTheme()
  const instructions = () => props.view.returnMode === "automatic" ? BROWSER_LOGIN_COPY.waiting
    : props.view.returnMode === "manual" ? BROWSER_LOGIN_COPY.paste : BROWSER_LOGIN_COPY.localPaste
  const lead = () => props.view.question ? LOGIN_QUESTION_COPY.lead(props.view.question) : BROWSER_LOGIN_COPY.lead(props.view.label)
  // The long address fills most of a small screen, so a refusal takes the rows of the instructions, which would
  // otherwise push it or the footer out of view.
  const instructed = () => props.view.refusal === undefined

  return (
    <box flexDirection="column" gap={1}>
      <text ref={(el: TextRenderable) => { createEffect(() => { el.content = new StyledText([stLink(props.view.url)(stFg(theme.primary)(props.view.url))]) }) }} wrapMode="char" />
      <box flexDirection="column">
        <text fg={theme.textMuted} wrapMode="word">{instructed() ? `${lead()} ${instructions()}` : lead()}</text>
        <Show when={instructed() ? props.view.token : undefined}>{(token) => <text fg={theme.textMuted} wrapMode="word">{token().hint}</text>}</Show>
      </box>
      <Show when={!props.view.submitted} fallback={<text fg={theme.textMuted}>{BROWSER_LOGIN_COPY.submitted}</text>}>
        <Show when={props.view.refusal}>{(refusal) => <text fg={theme.error} wrapMode="word">{refusal()}</text>}</Show>
        <box flexDirection="column">
          <box border={["top", "bottom", "left", "right"]} borderStyle="rounded" borderColor={theme.primary} paddingLeft={1} paddingRight={1}>
            <ControlledTextField presentation={props.presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} placeholder={BROWSER_LOGIN_COPY.placeholder} width={props.width} textColor={theme.text} placeholderColor={theme.textMuted} />
          </box>
          <MaskedLength presentation={props.presentation} />
        </box>
      </Show>
      <ModalFooter rows={[props.view.question ? LOGIN_QUESTION_COPY.finishHint : AUTH_CONTROL_COPY.browserCode]} align="left" />
    </box>
  )
}

/** The screen heads with the name of the command that opens it, then the
 *  nested view; the project-wide login question stands alone. */
const AUTH = KERNEL_COMMAND_NAMES.auth

/** The list offers providers to add, and the person connected none that serves models. */
function offersFirstProvider(rows: readonly AuthRow[]): boolean {
  const connected = (row: AuthRow) => (row.kind === "account" || row.kind === "provider-group" || (row.kind === "provider" && !row.add)) && row.option.group === "model"
  return rows.some((row) => row.kind === "provider" && row.add) && !rows.some(connected)
}

function viewTitle(view: AuthView): string {
  switch (view.kind) {
    case "login-question": return LOGIN_QUESTION_COPY.title
    case "list": return AUTH
    case "model-accounts":
    case "provider-models": return KERNEL_COMMAND_NAMES.available
    case "provider-settings": return `${AUTH} › ${view.option.label}`
    case "paid-use-question": return `${AUTH} › ${view.option.label} › Paid use`
    case "api-key-input": return `${AUTH} › ${view.label}`
    case "login-prompt":
    case "login-confirmation": return `${AUTH} › ${view.label}`
    case "rename-input": return `${AUTH} › Rename ${view.label}`
    case "profile-create-input": return `${AUTH} › Create profile`
    case "profile-rename-input": return `${AUTH} › Rename ${view.label}`
    case "profile-delete-confirmation": return `${AUTH} › Delete profile`
    case "device-code":
    case "browser-auth": return view.question ? LOGIN_QUESTION_COPY.title : `${AUTH} › ${view.label}`
  }
}
