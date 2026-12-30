import { createMemo, createSignal, type Accessor } from "solid-js"
import type { FrontendMutation, MutationResult } from "../../../../../protocol/runtime/app-service-types.js"
import type { RuntimePosition } from "../../../../../protocol/runtime/runtime-ui-protocol-types.js"
import { subscriptionSpendConsentEnvelopeIds, type SubscriptionSpendConsentMutation, type SubscriptionSpendConsentView } from "../../../../../protocol/auth/subscription-spend-consent-protocol-types.js"
import { createKeyedListSelection } from "../../../../components/modal/select/create-keyed-list-selection.js"
import type { ModalHandle } from "../../../../components/modal-stack.js"
import { SUBSCRIPTION_SPEND_CONSENT_COPY } from "../../../../components/modal/modal-copy.js"
import { createSubscriptionSpendConsentInput } from "./use-subscription-spend-consent-modal.js"
import type { AvailableConsentView, ConsentSurface, SubscriptionSpendConsentControlState } from "../../../../modals/auth/subscription-spend-consent-types.js"

type ConsentMode = AvailableConsentView["accounts"][number]["modes"][number]

function modeAwaitsAnswer(mode: ConsentMode): boolean {
  return mode.decision === "unreviewed"
}

const ACTION_STOP = "action"

/** The highlight's stops in travel order, each paid mode by its own name. Provider Settings puts its action first
 *  because the Models button sits above the rows; the question puts Continue
 *  last because it sits below them. */
function stopsOf(modeList: readonly ConsentMode[], surface: ConsentSurface): readonly string[] {
  const paidModes = modeList.map(({ mode }) => mode)
  return surface === "settings" ? [ACTION_STOP, ...paidModes] : [...paidModes, ACTION_STOP]
}

/** The evidence a write carries so the service can refuse a decision made on a stale view. */
interface WriteEvidence {
  readonly canonicalConsent: AvailableConsentView
  readonly snapshotPosition: RuntimePosition
  readonly envelopeIds: readonly string[]
}

type DetailState = Omit<Extract<SubscriptionSpendConsentControlState, { kind: "detail" }>, "cursor"> & WriteEvidence
type ControllerState = Extract<SubscriptionSpendConsentControlState, { kind: "closed" }> | DetailState

interface SubscriptionSpendConsentControlDeps {
  dispatch: (mutation: Extract<FrontendMutation, SubscriptionSpendConsentMutation>) => Promise<MutationResult<SubscriptionSpendConsentMutation>>
  refresh: (profileId: string) => Promise<{ consent: SubscriptionSpendConsentView; snapshotPosition: RuntimePosition } | undefined>
  /** A question was answered and committed; the caller decides what follows. */
  onAnswered: (consent: SubscriptionSpendConsentView, snapshotPosition: RuntimePosition) => void
  /** The question closed without a recorded answer because the write failed. */
  onAnswerFailed: () => void
  /** A checkbox write failed after its view was dismissed. Report without reopening it. */
  onDismissedTickFailed: (feedback: string) => void
  openBrowser: (url: string) => Promise<boolean>
}

export interface SubscriptionSpendConsentControl {
  state: Accessor<SubscriptionSpendConsentControlState>
  /** Provider Settings rows for one account. Each toggle writes at once; closing writes nothing. */
  openProviderSettings: (consent: SubscriptionSpendConsentView, snapshotPosition: RuntimePosition, accountCorrelationId: string, owner: ModalHandle, focusEnvelopeId?: string) => void
  /** The paid-use question for one account: closing records "not allowed" for its unanswered modes. */
  openQuestion: (consent: SubscriptionSpendConsentView, snapshotPosition: RuntimePosition, accountCorrelationId: string, owner: ModalHandle) => void
  close: () => void
  toggle: (envelopeId: string) => Promise<void>
  /** Continue, Escape, the frame's close affordance, or q on the question. */
  decline: () => Promise<void>
  handleKey: (event: { name: string; sequence?: string; preventDefault?: () => void }) => boolean
}

export function useSubscriptionSpendConsentControl(deps: SubscriptionSpendConsentControlDeps): SubscriptionSpendConsentControl {
  const [state, setState] = createSignal<ControllerState>({ kind: "closed" })
  const selection = createKeyedListSelection(() => { const current = state(); return current.kind === "detail" ? stopsOf(modes(current), current.surface) : [] })
  const shown = createMemo((): SubscriptionSpendConsentControlState => {
    const current = state()
    return current.kind === "detail" ? { ...current, cursor: modes(current).findIndex(({ mode }) => mode === selection.key()) } : current
  })
  let owner: ModalHandle | undefined
  let closeRequested = false

  function open(consent: SubscriptionSpendConsentView, snapshotPosition: RuntimePosition, accountCorrelationId: string, nextOwner: ModalHandle, surface: ConsentSurface, focusEnvelopeId?: string): void {
    if (consent.kind !== "available" || !nextOwner.isOpen()) return
    const account = consent.accounts.find((candidate) => candidate.accountCorrelationId === accountCorrelationId)
    if (!account) return
    closeRequested = false
    // The question opens on the first mode it asks about; Provider Settings opens on its Models button.
    const requested = focusEnvelopeId !== undefined
      ? account.modes.find((mode) => mode.envelopeId === focusEnvelopeId)
      : surface === "question" ? account.modes.find(modeAwaitsAnswer) : undefined
    setState({
      kind: "detail",
      savingEnvelopeIds: [],
      consent: { ...consent, accounts: [account] },
      canonicalConsent: consent,
      snapshotPosition,
      envelopeIds: subscriptionSpendConsentEnvelopeIds(consent),
      surface,
    })
    selection.choose(requested?.mode ?? ACTION_STOP)
    owner = nextOwner
  }

  function close(): void {
    closeRequested = false
    owner = undefined
    setState({ kind: "closed" })
  }

  function modes(current: DetailState) {
    return current.consent.accounts.flatMap((account) => account.modes)
  }

  function moveCursor(offset: -1 | 1): void {
    const current = state()
    if (current.kind !== "detail" || current.savingEnvelopeIds.length > 0) return
    selection.select(Math.max(0, Math.min(stopsOf(modes(current), current.surface).length - 1, selection.cursor() + offset)))
  }

  async function toggle(envelopeId: string): Promise<void> {
    const current = state()
    if (current.kind !== "detail" || current.savingEnvelopeIds.length > 0) return
    const mode = modes(current).find((candidate) => candidate.envelopeId === envelopeId)
    // A paid mode that took the highlight of one that left is confirmed first, so no key allows what the person did not choose.
    if (!mode || !selection.claim(stopsOf(modes(current), current.surface).indexOf(mode.mode))) return
    const checked = mode.decision === "accepted"
    const tickOwner = owner
    await commit(current, [envelopeId], checked ? [] : [envelopeId])
    if (closeRequested && owner === tickOwner && tickOwner?.isOpen()) {
      closeRequested = false
      await decline()
    }
  }

  function mutationBase(current: WriteEvidence) {
    return { profileId: current.canonicalConsent.profileId, usageGeneration: current.canonicalConsent.usageGeneration, authorityIncarnation: current.canonicalConsent.authorityIncarnation, authorityRevision: current.canonicalConsent.authorityRevision, clientSnapshotPosition: current.snapshotPosition, envelopeIds: current.envelopeIds }
  }

  function mutationIsCurrent(pending: DetailState, pendingOwner: ModalHandle | undefined): boolean {
    return state() === pending && owner === pendingOwner && pendingOwner?.isOpen() === true
  }

  async function refreshStale(pending: DetailState, pendingOwner: ModalHandle | undefined): Promise<void> {
    const refreshed = await deps.refresh(pending.canonicalConsent.profileId)
    if (!mutationIsCurrent(pending, pendingOwner)) {
      deps.onDismissedTickFailed(SUBSCRIPTION_SPEND_CONSENT_COPY.mutationFeedback.stale)
      return
    }
    if (!refreshed || refreshed.consent.kind !== "available") {
      setState({ ...pending, savingEnvelopeIds: [], feedback: SUBSCRIPTION_SPEND_CONSENT_COPY.mutationFeedback.staleUnavailable })
      return
    }
    const accountId = pending.consent.accounts[0]?.accountCorrelationId
    const account = refreshed.consent.accounts.find((candidate) => candidate.accountCorrelationId === accountId)
    if (!account) {
      setState({ ...pending, savingEnvelopeIds: [], feedback: SUBSCRIPTION_SPEND_CONSENT_COPY.mutationFeedback.staleUnavailable })
      return
    }
    setState({
      ...pending,
      consent: { ...refreshed.consent, accounts: [account] },
      canonicalConsent: refreshed.consent,
      snapshotPosition: refreshed.snapshotPosition,
      envelopeIds: subscriptionSpendConsentEnvelopeIds(refreshed.consent),
      savingEnvelopeIds: [],
      feedback: SUBSCRIPTION_SPEND_CONSENT_COPY.mutationFeedback.stale,
    })
  }

  function feedbackFor(result: MutationResult<SubscriptionSpendConsentMutation>): string {
    return result.kind === "stale"
      ? SUBSCRIPTION_SPEND_CONSENT_COPY.mutationFeedback.stale
      : result.kind === "contention"
        ? SUBSCRIPTION_SPEND_CONSENT_COPY.mutationFeedback.contention
        : result.kind === "invalid-envelope"
          ? SUBSCRIPTION_SPEND_CONSENT_COPY.mutationFeedback.invalidEnvelope
          : SUBSCRIPTION_SPEND_CONSENT_COPY.mutationFeedback.storageFailure
  }

  /** Writes one decision set. `reviewed` names the envelopes this write decides;
   *  every reviewed envelope not in `accepted` becomes declined. */
  async function commit(current: DetailState, reviewed: readonly string[], accepted: readonly string[], closing = false): Promise<void> {
    const pending = { ...current, savingEnvelopeIds: reviewed, feedback: undefined }
    const pendingOwner = owner
    setState(pending)
    const failed = (feedback: string): void => {
      if (!mutationIsCurrent(pending, pendingOwner)) {
        if (!closing) deps.onDismissedTickFailed(feedback)
        return
      }
      if (closing) { close(); deps.onAnswerFailed() }
      else setState({ ...pending, savingEnvelopeIds: [], feedback })
    }
    try {
      const result = reviewed.length === 0
        ? { kind: "committed" as const, consent: current.canonicalConsent }
        : await deps.dispatch({ type: "subscription_spend_consent.save", ...mutationBase(current), reviewedEnvelopeIds: reviewed, acceptedEnvelopeIds: accepted })
      if (result.kind === "committed") {
        if (!mutationIsCurrent(pending, pendingOwner)) return
        if (closing) { close(); deps.onAnswered(result.consent, pending.snapshotPosition) }
        else settle(pending, result.consent)
        return
      }
      if (!closing && result.kind === "stale" && mutationIsCurrent(pending, pendingOwner)) { await refreshStale(pending, pendingOwner); return }
      failed(feedbackFor(result))
    } catch {
      failed(SUBSCRIPTION_SPEND_CONSENT_COPY.mutationFeedback.dispatchFailure)
    }
  }

  function settle(pending: DetailState, consent: SubscriptionSpendConsentView): void {
    const accountCorrelationId = pending.consent.accounts[0]?.accountCorrelationId
    const account = consent.kind === "available" ? consent.accounts.find((candidate) => candidate.accountCorrelationId === accountCorrelationId) : undefined
    if (consent.kind !== "available" || account === undefined) { close(); return }
    setState({
      ...pending,
      consent: { ...consent, accounts: [account] },
      canonicalConsent: consent,
      envelopeIds: subscriptionSpendConsentEnvelopeIds(consent),
      savingEnvelopeIds: [],
    })
  }

  /** Closing the question is an answer: the modes still waiting for one become
   *  declined, and earlier acceptances are left alone. A write that fails still
   *  closes, because an unanswered mode is already off and the question returns
   *  at the next boundary. */
  async function decline(): Promise<void> {
    const current = state()
    if (current.kind !== "detail" || current.surface !== "question") return
    if (current.savingEnvelopeIds.length > 0) { closeRequested = true; return }
    const reviewed = modes(current).filter(modeAwaitsAnswer).map((mode) => mode.envelopeId)
    await commit(current, reviewed, [], true)
  }

  const handleKey = createSubscriptionSpendConsentInput({ state: shown, toggle, moveCursor, decline, openBrowser: deps.openBrowser })

  return {
    state: shown,
    openProviderSettings: (consent, snapshotPosition, accountCorrelationId, nextOwner, focusEnvelopeId) => open(consent, snapshotPosition, accountCorrelationId, nextOwner, "settings", focusEnvelopeId),
    openQuestion: (consent, snapshotPosition, accountCorrelationId, nextOwner) => open(consent, snapshotPosition, accountCorrelationId, nextOwner, "question"),
    close,
    toggle,
    decline,
    handleKey,
  }
}
