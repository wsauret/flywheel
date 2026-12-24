import type { AuthView } from "../../../../../modals/auth/auth-modal-options.js"
import { copyNotice } from "../../../../../terminal/clipboard.js"
import type { AuthModalDeps } from "../auth-modal-types.js"

/** The clipboard copies of a device login's code: once when the code appears, and again on c. */
export function createAuthModalDeviceCodeCopy(deps: Pick<AuthModalDeps, "clipboard" | "showToast"> & { readonly view: () => AuthView }) {
  /** Copies a code that just appeared. */
  function copyShown(userCode: string): void {
    void deps.clipboard.copy(userCode).then((outcome) => deps.showToast(copyNotice(outcome, "code")))
  }

  /** Copies the code that the device-code view shows, as the person asked. */
  function copyRequested(): void {
    const view = deps.view()
    if (view.kind === "device-code" && view.userCode !== undefined) copyShown(view.userCode)
  }

  return { copyShown, copyRequested }
}
