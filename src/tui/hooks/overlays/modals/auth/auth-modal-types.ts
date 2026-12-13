import type { Accessor, JSX } from "solid-js"
import type { RuntimeAuthProfileView, RuntimeAuthStatusScope, RuntimeAuthView } from "../../../../../protocol/auth/auth-status-protocol-types.js"
import type { AttachedRuntimeClient } from "../../../../../protocol/runtime/app-service-types.js"
import type { ExternalUrlOpener } from "../../../../../infra/substrate/output/notify/open-external-url.js"
import type { ModalContext } from "../../../../components/modal-stack.js"
import type { Clipboard } from "../../../../terminal/clipboard.js"
import type { ShellServices } from "../../../state/shell-state.js"
import type { AuthProfileSelection } from "../profile/auth-profile-selection.js"
import type { AuthRow, AuthView, DisconnectConfirmation, LocalServerDialog, ProviderOption } from "../../../../modals/auth/auth-modal-options.js"
import type { SubscriptionSpendConsentControl } from "./use-subscription-spend-consent-control.js"
import type { TextEditorPresentation } from "../../../../terminal/keymap/text-entry.js"
import type { SignInPage } from "../../../../terminal-attach.js"
import type { ProviderModelTarget } from "../../../../../protocol/auth/provider-model-preference-protocol-types.js"

/** One subscription account, named as a provider-model view names it. */
export type SubscriptionAccountTarget = Omit<Extract<ProviderModelTarget, { kind: "subscription" }>, "kind">

/** What the auth modal needs. Every credential write it starts is a runtime
 *  mutation on `appService`, so the runtime that serves the session owns it. */
export interface AuthModalDeps {
  auth: Accessor<RuntimeAuthView | undefined>
  authProfileSelection?: AuthProfileSelection
  openProfileSwitcher?: () => void
  modal: ModalContext
  renderModal: () => JSX.Element
  showToast: ShellServices["showToast"]
  appService: Pick<AttachedRuntimeClient, "dispatch" | "query" | "subscribe" | "onLane">
  openBrowser: ExternalUrlOpener
  /** Who opens a login's sign-in page, as this terminal's attach decides. */
  signInPage: SignInPage
  clipboard: Clipboard
}

/** An instance id identifies an account only within its profile and provider. */
export interface AuthActionTarget {
  readonly profileId: string
  readonly providerId: ProviderOption["id"]
  readonly instanceId?: string
  readonly accountCorrelationId?: string
}

/** One manual sign-in, from the first field through the runtime's last question. */
export interface ManualLogin extends AuthActionTarget {
  readonly scope: RuntimeAuthStatusScope
  readonly ownerLabel: string
  readonly label: string
  readonly keyPrefix?: string
}

export interface AuthModalState {
  view: AuthView
  login: ManualLogin | undefined
  /** A Disconnect that waits on the person's answer. It covers the view without replacing it, so Cancel returns to
   *  the same list row or settings page. */
  disconnect: AuthActionTarget | undefined
  cursor: number
  providers: ProviderOption[]
  apiKeyDraft: string
  textDraft: string
  attemptId: number
  attemptKind: "provider" | "profile" | undefined
  policyOverride: boolean | undefined
  policyProfileId: string | undefined
  policyRevision: number | undefined
  policyChanging: boolean
  policyFeedback: string | undefined
}

export interface AuthModalHook {
  authView: Accessor<AuthView>
  disconnectConfirmation: Accessor<DisconnectConfirmation | undefined>
  confirmDisconnect: () => void
  cancelDisconnect: () => void
  /** The Add local server field or a local server's remove question, while one is open. */
  localServer: Accessor<LocalServerDialog | undefined>
  confirmLocalRemove: () => void
  closeLocalServer: () => void
  profileAttemptPending: Accessor<boolean>
  authRows: Accessor<AuthRow[]>
  authModalCursor: Accessor<number>
  apiKeyDraft: Accessor<string>
  authInputPresentation: Accessor<TextEditorPresentation>
  profile: Accessor<RuntimeAuthProfileView | undefined>
  openAuthModal: () => void
  /** Push over Models when nested, otherwise open from the settings tree. */
  openAvailableModels: (nested?: boolean, defaults?: AuthModalDeps["auth"]) => void
  /** Opens a current project-wide login episode; returns false when it is no longer asking. */
  openLoginQuestion: (questionId: string, onUndelivered?: () => void) => boolean
  answerLoginQuestion: (login: boolean) => void
  /** Answers the runtime's question before a new paid account replaces free-plan accounts: true replaces them. */
  answerLoginConfirmation: (replace: boolean) => void
  openAuthAccountDetail: (auth: RuntimeAuthView, snapshotPosition: number, account: SubscriptionAccountTarget, focusEnvelopeId?: string) => boolean
  /** Opens the paid-use question for one account; closing it records an answer. */
  openPaidUseQuestion: (auth: RuntimeAuthView, snapshotPosition: number, account: SubscriptionAccountTarget) => boolean
  closeAuthModal: () => void
  finishRename: () => void
  selectProvider: (index: number) => void
  focusProvider: (providerId: string) => boolean
  selectProviderModel: (index: number) => void
  recheckProviderModels: () => void
  openAccountModels: () => void
  toggleFreeRoutes: () => void
  subscriptionSpendConsent: SubscriptionSpendConsentControl
}
