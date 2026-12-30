/** @jsxImportSource @opentui/solid */

import { Key } from "@solid-primitives/keyed"
import { type ScrollBoxRenderable, StyledText, bold as stBold, fg as stFg, link as stLink, type TextRenderable } from "@opentui/core"
import { useTheme } from "@tui/context/theme"
import type { TuiTheme } from "@tui/context/theme/tui-theme"
import { useModalDimensions } from "@tui/components/modal/use-modal-dimensions"
import { ModalFrame } from "@tui/components/modal/modal-frame"
import { READING_RETRY_HOTKEY } from "@tui/components/modal/reading-retry"
import type { Held } from "../../../protocol/runtime/reading.js"
import { createEffect, createMemo, createSignal, For, Index, Match, Show, Switch, type Accessor } from "solid-js"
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
import { ProfileDeletionQuestionView, profileDeletionReading } from "./profile-deletion-question.js"
import { ServerDialogView } from "./server-dialog.js"
import { SERVER_COPY, serverApiNote } from "../../../protocol/client/auth/server-copy.js"
import { Facts, Section, type Fact } from "../../components/modal/modal-section.js"
import { Button } from "../../components/controls/button.js"
import { AUTH_CONTROL_COPY, MODAL_FRAME_WIDTHS, SUBSCRIPTION_SPEND_CONSENT_COPY } from "../../components/modal/modal-copy.js"
import { CONSENT_ACTION_CURSOR, type SubscriptionSpendConsentControlState } from "./subscription-spend-consent-types.js"
import { paidUseQuestionFooterRows, paidUseQuestionLines, subscriptionSpendConsentDetail, subscriptionSpendFooterRows, subscriptionSpendWarnsPrepaid } from "./subscription-spend-consent-modal.js"
import { displayWidth, truncateToWidth, useWrappedLineCount } from "../../terminal/text.js"
import { providerCatalogStatusText } from "./provider-catalog-text.js"
import { useKeyedListScroll } from "../../components/modal/scroll/use-keyed-list-scroll.js"
import { BOLD } from "../../terminal/text-attributes.js"
import { KERNEL_COMMAND_NAMES } from "../../../protocol/commands/command-names.js"

function apiKeyPlaceholder(prefix: string | undefined): string {
  return prefix === undefined ? "API key" : `${prefix}....`
}

interface AuthModalProps {
  view: AuthView
  /** The auth behind the rows. The frame's border says that it is read, or why it failed with the key that retries. */
  auth?: Held<unknown>
  /** A Disconnect that waits on the person's answer, shown in place of the view. */
  disconnect?: DisconnectConfirmation | undefined
  /** A step of Add server or a server's remove question, shown in place of the view. */
  serverDialog?: ServerDialog | undefined
  onConfirmServerRemove?: () => void
  onLeaveServerDialog?: () => void
  /** The write that runs, which the border names. What `view` itself waits for shows without it. */
  busy?: string | undefined
  /** Whether a login or a disconnect that the provider page started runs, so its other controls wait. */
  working?: boolean | undefined
  rows: AuthRow[]
  /** The highlighted row of the list that shows. */
  cursor: number
  /** Changes when the person moves that highlight. */
  navigationRevision?: number | undefined
  inputPresentation: TextEditorPresentation
  consent?: Accessor<SubscriptionSpendConsentControlState>
  onSelect: (index: number) => void
  onSelectModel?: (index: number) => void
  onToggleAutoEnable?: () => void
  onRecheckModels?: () => void
  onRetryModels?: () => void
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
    <ModalFrame title={props.serverDialog !== undefined ? `${AUTH} › ${props.serverDialog.kind === "remove" ? "Remove server" : SERVER_COPY.action}` : props.disconnect === undefined ? viewTitle(props.view) : `${AUTH} › Disconnect`} width={modalWidth()} busy={props.busy ?? waitsFor(props.view, props.serverDialog, props.consent?.())} reading={props.view.kind === "profile-deletion" ? profileDeletionReading(props.view.question) : props.auth && { of: props.auth, what: "authentication", retryHotkey: READING_RETRY_HOTKEY }} maxHeight={props.view.kind === "paid-use-question" && props.disconnect === undefined && props.serverDialog === undefined ? termHeight() : undefined} onClose={() => props.onClose()} onMouseDown={props.onRenameBlur}>
      <Show when={"ownerLabel" in props.view && props.view.ownerLabel} fallback={<Show when={props.view.kind === "list" && offersFirstProvider(props.rows)} fallback={<box height={1} flexShrink={0} />}><text fg={theme.text} flexShrink={0}>Connect a model provider to start.</text></Show>}>
        {(label) => <text fg={theme.textMuted} wrapMode="word">{label()}</text>}
      </Show>
      <Show when={props.serverDialog} fallback={<Show when={props.disconnect} fallback={<Switch>
        <Match when={props.view.kind === "login-question" ? props.view : undefined}>
          {(v) => <LoginQuestionView view={v()} onAnswer={props.onAnswerLoginQuestion} />}
        </Match>
        <Match when={props.view.kind === "login-confirmation" ? props.view : undefined}>
          {(v) => <LoginConfirmationView view={v()} onAnswer={props.onAnswerLoginConfirmation ?? (() => {})} />}
        </Match>
        <Match when={props.view.kind === "list"}>
          <ProviderList rows={props.rows} cursor={props.cursor} navigationRevision={props.navigationRevision} maxHeight={listMaxHeight()} rowWidth={modalWidth() - 9} onSelect={props.onSelect} />
          <box paddingTop={1}>
            <ModalFooter rows={listFooter(props.rows, props.cursor)} lines={footerLines()} />
          </box>
        </Match>
        <Match when={props.view.kind === "model-accounts" ? props.view : undefined}>
          {(v) => <ModelAccountsView view={v()} cursor={props.cursor} navigationRevision={props.navigationRevision} maxHeight={listMaxHeight()} onSelect={props.onSelectModel ?? (() => {})} />}
        </Match>
        <Match when={props.view.kind === "provider-models" ? props.view : undefined}>
          {(v) => <ProviderModelsView view={v()} cursor={props.cursor} navigationRevision={props.navigationRevision} presentation={props.inputPresentation} width={Math.max(1, modalWidth() - 10)} height={listMaxHeight()} onRetry={props.onRetryModels ?? (() => {})} onSelect={props.onSelectModel ?? (() => {})} onToggleAutoEnable={props.onToggleAutoEnable ?? (() => {})} onRecheck={props.onRecheckModels ?? (() => {})} />}
        </Match>
        <Match when={props.view.kind === "provider-settings" ? props.view : undefined}>
          {(v) => <ProviderSettingsView view={v()} waits={props.working === true} consent={props.consent?.()} onOpenModels={props.onOpenModels ?? (() => {})} onToggleFreeRoutes={props.onToggleFreeRoutes ?? (() => {})} onToggle={props.onToggleConsent ?? (() => {})} />}
        </Match>
        <Match when={props.view.kind === "paid-use-question" ? props.view : undefined}>
          {(v) => <PaidUseQuestionView view={v()} consent={props.consent?.()} onToggle={props.onToggleConsent ?? (() => {})} onContinue={props.onContinueConsent ?? (() => {})} />}
        </Match>
        <Match when={props.view.kind === "api-key-input" ? props.view : undefined}>
          {(v) => <ApiKeyInputView presentation={props.inputPresentation} keyPrefix={v().keyPrefix} width={Math.max(1, modalWidth() - 10)} />}
        </Match>
        <Match when={props.view.kind === "login-prompt" ? props.view : undefined}>
          {(v) => <LoginPromptView presentation={props.inputPresentation} submitted={v().submitted === true} prompt={v().prompt} width={Math.max(1, modalWidth() - 10)} />}
        </Match>
        <Match when={props.view.kind === "rename-input"}>
          <RenameInputView presentation={props.inputPresentation} width={Math.max(1, modalWidth() - 10)} />
        </Match>
        <Match when={props.view.kind === "profile-create-input" ? props.view : undefined}>
          {(v) => <ProfileInputView presentation={props.inputPresentation} error={v().error} width={Math.max(1, modalWidth() - 10)} />}
        </Match>
        <Match when={props.view.kind === "profile-rename-input" ? props.view : undefined}>
          {(v) => <ProfileInputView presentation={props.inputPresentation} renaming error={v().error} width={Math.max(1, modalWidth() - 10)} />}
        </Match>
        <Match when={props.view.kind === "profile-deletion" ? props.view : undefined}>
          {(v) => <ProfileDeletionQuestionView question={v().question} maxHeight={listMaxHeight()} />}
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


function ProviderList(props: { rows: AuthRow[]; cursor: number; navigationRevision: number | undefined; maxHeight: number; rowWidth: number; onSelect: (index: number) => void }) {
  const { theme } = useTheme()
  const wrappedLineCount = useWrappedLineCount()
  const [viewportWidth, setViewportWidth] = createSignal(0)
  const [scrollbox, setScrollbox] = createSignal<ScrollBoxRenderable>()
  const rowWidth = () => viewportWidth() ? viewportWidth() - 3 : props.rowWidth
  /** The lines that a row takes: a heading stands off from the rows above it, and a file problem wraps. */
  const linesOf = (row: AuthRow, index: number): number => {
    if (row.kind === "heading") return index === 0 ? 1 : 2
    if (row.kind !== "file-attention") return 1
    const width = Math.max(1, (viewportWidth() || props.rowWidth + 3) - 4)
    return 2 + wrappedLineCount(row.attention.message, width) + wrappedLineCount(row.attention.path, width)
  }
  const lines = createMemo(() => props.rows.flatMap((row, index) => Array.from({ length: linesOf(row, index) }, (_, line) => ({ index, key: `${authRowKey(row)}:${line}` }))))
  const lineOf = (index: number): number => lines().findIndex((line) => line.index === index)
  /** The first line to show with the highlighted row: the heading and the provider name right above it. */
  const anchor = (): number => {
    let first = props.cursor
    while (first > 0 && (props.rows[first - 1]?.kind === "heading" || props.rows[first - 1]?.kind === "provider-group")) first--
    return lineOf(first)
  }
  useKeyedListScroll({
    scrollbox, keys: () => lines().map((line) => line.key), cursor: () => lineOf(props.cursor), anchor,
    height: () => props.maxHeight, navigationRevision: () => props.navigationRevision,
  })
  function rowOf<K extends AuthRow["kind"]>(row: AuthRow, kind: K): Extract<AuthRow, { kind: K }> | undefined {
    const matches = (candidate: AuthRow): candidate is Extract<AuthRow, { kind: K }> => candidate.kind === kind
    return matches(row) ? row : undefined
  }
  return (
    <scrollbox
      ref={setScrollbox}
      height={props.maxHeight}
      viewportOptions={{ onSizeChange() { setViewportWidth(this.width) } }}
      verticalScrollbarOptions={{ trackOptions: { foregroundColor: theme.border, backgroundColor: theme.backgroundElement } }}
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
    <text fg={theme.textMuted} wrapMode="word">{props.row.attention.message}</text>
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
    text,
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
  const detail = `${row.position}/${row.total} · ${row.scopeLabel}`
  const pad = Math.max(1, rowWidth - cursor.length - label.length - detail.length)
  return new StyledText([stFg(active ? theme.primary : theme.textMuted)(cursor), stFg(theme.text)(label), stFg(theme.textMuted)(" ".repeat(pad)), stFg(theme.textMuted)(detail)])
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

function ProviderSettingsView(props: { view: Extract<AuthView, { kind: "provider-settings" }>; waits: boolean; consent?: SubscriptionSpendConsentControlState; onOpenModels: () => void; onToggleFreeRoutes: () => void; onToggle: (envelopeId: string) => void }) {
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
  // A row of the paid-use list and the button above it name different keys, so the footer holds the most lines of both.
  const footerLines = () => accountTarget() !== undefined && capability() !== undefined ? 2 : undefined
  return <box flexDirection="column">
    <Section title="Account" first><Facts rows={facts()} /></Section>
    <Show when={capability()}>{(cap) => <PaidUse title="Paid use in Flywheel" capability={cap()} detail={detail()} waits={props.waits} onToggle={props.onToggle} />}</Show>
    <Show when={props.view.freeRoutes}>{(freeRoutes) => <Section title="Routing">
      <box onMouseDown={() => { if (!freeRoutes().changing) props.onToggleFreeRoutes() }}>
        <text fg={freeRoutes().changing || props.waits ? theme.textMuted : freeRoutes().enabled ? theme.success : theme.text}>{`  [${freeRoutes().enabled ? "x" : " "}] Include and prefer free routes`}</text>
      </box>
      <Feedback of={freeRoutes().feedback} />
    </Section>}</Show>
    <Show when={props.view.option.modelSelectionAvailable}><box marginTop={1}>
      {/* A disabled button drops its marker, which would move the label. */}
      <Button label={props.waits && modelsFocused() ? `> ${KERNEL_COMMAND_NAMES.available}` : KERNEL_COMMAND_NAMES.available} hotkey="enter" focused={modelsFocused()} disabled={props.waits} onPress={props.onOpenModels} />
    </box></Show>
    <box marginTop={1}><ModalFooter rows={footer()} align="left" lines={footerLines()} /></box>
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

/** Why the last change of a section was refused. Its line is there before, so a refusal moves nothing. */
function Feedback(props: { of: string | undefined }) {
  const { theme } = useTheme()
  return <text fg={theme.warning} wrapMode="word">{props.of ?? " "}</text>
}

/** Each supported paid mode has a consent checkbox; usage evidence is information only. */
function PaidUse(props: { title: string; capability: SettingsCapability; detail: ReturnType<typeof subscriptionSpendConsentDetail>; waits?: boolean; onToggle: (envelopeId: string) => void }) {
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
        <text fg={props.detail === undefined || saving() || props.waits ? theme.textMuted : checked() ? theme.success : theme.text}>{props.detail === undefined
          ? `  ${label(mode())}  ${[checked() ? "On" : "Off", reading().status].filter(Boolean).join(" · ")}`
          : `${focused() ? ">" : " "} [${checked() ? "x" : " "}] ${label(mode()).padEnd(width())}  ${reading().status}`}</text>
        <Show when={reading().details.length > 0}><text fg={theme.textMuted}>{`${props.detail === undefined ? "  " : "      "}${reading().details.join(" · ")}`}</text></Show>
      </box>
    }}</Index>
    <Feedback of={props.detail?.feedback} />
    <Show when={subscriptionSpendWarnsPrepaid(props.detail, props.capability)}><text fg={theme.warning}>{SUBSCRIPTION_SPEND_CONSENT_COPY.prepaidWarning}</text></Show>
    <Show when={props.capability.billingUrl}>{(url) => <Facts rows={[{ label: "Billing", value: url(), tone: "muted" }]} />}</Show>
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

function RenameInputView(props: { presentation: TextEditorPresentation; width: number }) {
  const { theme } = useTheme()
  return <box flexDirection="column" gap={1}>
    <text fg={theme.textMuted}>Name: (leave blank to clear)</text>
    <box border={["top", "bottom", "left", "right"]} borderStyle="rounded" borderColor={theme.primary} paddingLeft={1} paddingRight={1} onMouseDown={(event) => event.stopPropagation()}><ControlledTextField presentation={props.presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} width={props.width} textColor={theme.text} /></box>
    <ModalFooter rows={[AUTH_CONTROL_COPY.done]} align="left" />
  </box>
}

function ProfileInputView(props: { presentation: TextEditorPresentation; width: number; renaming?: boolean; error?: string }) {
  const { theme } = useTheme()
  return <box flexDirection="column" gap={1}>
    <text fg={theme.textMuted}>Name:</text>
    <box border={["top", "bottom", "left", "right"]} borderStyle="rounded" borderColor={theme.primary} paddingLeft={1} paddingRight={1} onMouseDown={(event) => event.stopPropagation()}><ControlledTextField presentation={props.presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} width={props.width} textColor={theme.text} /></box>
    <text fg={theme.error} wrapMode="word">{props.error ?? " "}</text>
    <ModalFooter rows={[props.renaming ? AUTH_CONTROL_COPY.done : AUTH_CONTROL_COPY.save]} align="left" />
  </box>
}

function LoginQuestionView(props: { view: Extract<AuthView, { kind: "login-question" }>; onAnswer: (login: boolean) => void }) {
  const { theme } = useTheme()
  return <box flexDirection="column" gap={1}>
    <text fg={theme.text} wrapMode="word">{LOGIN_QUESTION_COPY.detail(props.view.question)}</text>
    <box flexDirection="row" gap={1}>
      <Button label={LOGIN_QUESTION_COPY.confirm} focused={props.view.choice === "login"} disabled={props.view.submitting} onPress={() => props.onAnswer(true)} />
      <Button label={LOGIN_QUESTION_COPY.decline} focused={props.view.choice === "decline"} disabled={props.view.submitting} onPress={() => props.onAnswer(false)} />
    </box>
    <ModalFooter rows={props.view.submitting ? [LOGIN_QUESTION_COPY.cancelHint] : ["←/→/tab choose", "enter answer", LOGIN_QUESTION_COPY.cancelHint]} lines={3} />
  </box>
}

/** The runtime's question before a new paid account replaces the free-plan accounts of its provider. */
function LoginConfirmationView(props: { view: Extract<AuthView, { kind: "login-confirmation" }>; onAnswer: (replace: boolean) => void }) {
  const { theme } = useTheme()
  return <box flexDirection="column" gap={1}>
    <text fg={theme.text} wrapMode="word">{props.view.message}</text>
    <box flexDirection="row" gap={1}>
      <Button label="Replace" focused={props.view.choice === "replace"} disabled={props.view.submitting} onPress={() => props.onAnswer(true)} />
      <Button label="Keep free account" focused={props.view.choice === "keep"} disabled={props.view.submitting} onPress={() => props.onAnswer(false)} />
    </box>
    <ModalFooter rows={props.view.submitting ? ["esc close"] : ["←/→/tab choose", "enter answer", "esc keep free account"]} lines={3} />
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

function LoginPromptView(props: { presentation: TextEditorPresentation; submitted: boolean; prompt: RuntimeAuthLoginPrompt; width: number }) {
  const { theme } = useTheme()
  return (
    <box flexDirection="column" gap={1}>
      <text fg={theme.textMuted}>{`${props.prompt.message}:`}</text>
      <box border={["top", "bottom", "left", "right"]} borderStyle="rounded" borderColor={theme.primary} paddingLeft={1} paddingRight={1}>
        <ControlledTextField presentation={props.presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} placeholder={props.prompt.placeholder ?? ""} width={props.width} textColor={props.submitted ? theme.textMuted : theme.text} placeholderColor={theme.textMuted} />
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
      <Show when={props.view.refusal}>{(refusal) => <text fg={theme.error} wrapMode="word">{refusal()}</text>}</Show>
      <box flexDirection="column">
        <box border={["top", "bottom", "left", "right"]} borderStyle="rounded" borderColor={props.view.submitted ? theme.border : theme.primary} paddingLeft={1} paddingRight={1}>
            <ControlledTextField presentation={props.presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} placeholder={BROWSER_LOGIN_COPY.placeholder} width={props.width} textColor={theme.text} placeholderColor={theme.textMuted} />
          </box>
          <MaskedLength presentation={props.presentation} />
        </box>
      <ModalFooter rows={[props.view.question ? LOGIN_QUESTION_COPY.finishHint : AUTH_CONTROL_COPY.browserCode]} align="left" />
    </box>
  )
}

/** The screen heads with the name of the command that opens it, then the
 *  nested view; the project-wide login question stands alone. */
const AUTH = KERNEL_COMMAND_NAMES.auth

/** The request that `view` or the dialog over it waits for, in the words of the frame's border. */
function waitsFor(view: AuthView, dialog: ServerDialog | undefined, consent: SubscriptionSpendConsentControlState | undefined): string | undefined {
  if (dialog?.kind === "address" && dialog.phase === "checking" || dialog?.kind === "key" && dialog.checking) return SERVER_COPY.checking
  if (dialog?.kind === "remove" && dialog.removing) return "Removing..."
  switch (view.kind) {
    case "login-question": return view.submitting && LOGIN_QUESTION_COPY.starting
    case "login-confirmation": return view.submitting && REPLACING_FREE_PLAN
    case "login-prompt": return view.submitted && "Connecting..."
    case "browser-auth": return view.submitted && BROWSER_LOGIN_COPY.submitted
    case "provider-settings":
    case "paid-use-question": return (consent?.kind === "detail" && consent.savingEnvelopeIds.length > 0) || ("freeRoutes" in view && view.freeRoutes?.changing) ? "Saving..." : undefined
    default: return undefined
  }
}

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
    case "profile-deletion": return `${AUTH} › Delete profile`
    case "device-code":
    case "browser-auth": return view.question ? LOGIN_QUESTION_COPY.title : `${AUTH} › ${view.label}`
  }
}
