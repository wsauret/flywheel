import type { RuntimeClient } from "../../../../../protocol/runtime/app-service-types.js"
import { sameProviderModelTarget, type ProviderModelTarget } from "../../../../../protocol/auth/provider-model-preference-protocol-types.js"
import type { AuthView } from "../../../../modals/auth/auth-modal-options.js"
import type { ShellServices } from "../../../state/shell-state.js"

type ProviderSettingsView = Extract<AuthView, { readonly kind: "provider-settings" }>
type FreeRoutes = NonNullable<ProviderSettingsView["freeRoutes"]>

const FREE_ROUTES_NOT_SAVED = "Free-route preference could not be saved"

interface ProviderModelControlsDeps {
  readonly view: () => AuthView
  /** The profile that a write may name, or undefined while another chat's auth stands in. */
  readonly profileId: () => string | undefined
  /** The profile that the page draws. */
  readonly shownProfileId: () => string | undefined
  readonly dispatch: RuntimeClient["dispatch"]
  readonly query: RuntimeClient["query"]
  readonly showToast: ShellServices["showToast"]
  /** Whether a login or a disconnect of the page runs. The page then takes no other action. */
  readonly working: () => boolean
  readonly setView: (view: ProviderSettingsView) => void
  readonly loadModels: (target: ProviderModelTarget, title: string) => Promise<void>
}

/** Owns provider-settings actions that read or replace account model policy. */
export function createAuthModalProviderModelControls(deps: ProviderModelControlsDeps) {
  function openModels(): void {
    const view = deps.view()
    if (view.kind !== "provider-settings" || !view.option.modelSelectionAvailable || deps.working()) return
    void deps.loadModels(view.target.modelTarget, view.option.label)
  }

  async function toggleFreeRoutes(): Promise<void> {
    const asked = deps.view()
    const profileId = deps.profileId()
    if (asked.kind !== "provider-settings" || asked.freeRoutes === undefined || asked.freeRoutes.changing || profileId === undefined || deps.working()) return
    const previous = asked.freeRoutes
    const target = asked.target.modelTarget
    /** Shows the outcome on the page as it is published now, and says whether the person is still on that page. */
    const show = (freeRoutes: FreeRoutes | undefined): boolean => {
      const view = deps.view()
      if (view.kind !== "provider-settings" || deps.shownProfileId() !== profileId || !sameProviderModelTarget(view.target.modelTarget, target)) return false
      const { freeRoutes: _replaced, ...page } = view
      deps.setView(freeRoutes === undefined ? page : { ...page, freeRoutes })
      return true
    }
    show({ enabled: previous.enabled, eligibilityRevision: previous.eligibilityRevision, changing: true })
    try {
      const result = await deps.dispatch({ type: "provider_free_routes.set", queriedProfileId: profileId, queriedEligibilityRevision: previous.eligibilityRevision, target, enabled: !previous.enabled })
      show("hidden" in result || result.freeRoutes === undefined ? undefined : { enabled: result.freeRoutes.enabled, eligibilityRevision: result.eligibilityRevision, changing: false })
    } catch {
      let saved: FreeRoutes | undefined = { ...previous, changing: false, feedback: FREE_ROUTES_NOT_SAVED }
      try {
        const { freeRoutes, eligibilityRevision } = await deps.query({ type: "provider_models.query", profileId, target })
        saved = freeRoutes && { enabled: freeRoutes.enabled, eligibilityRevision, changing: false, feedback: FREE_ROUTES_NOT_SAVED }
      } catch {
        // The page keeps the last saved value when it cannot be read again.
      }
      if (!show(saved)) deps.showToast({ message: `${asked.option.label}: ${FREE_ROUTES_NOT_SAVED}`, variant: "error" })
    }
  }

  return { openModels, toggleFreeRoutes }
}
