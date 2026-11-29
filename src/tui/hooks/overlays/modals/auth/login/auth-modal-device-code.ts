import { errorDetail, errorMessage } from "../../../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../../../infra/diagnostics/log.js"
import type { AuthView } from "../../../../../modals/auth/auth-modal-options.js"
import type { AuthModalDeps } from "../auth-modal-types.js"

const log = Log.create({ service: "auth-modal" })

/** The clipboard copies of a device login's code: once when the code appears, and again on c. */
export function createAuthModalDeviceCodeCopy(deps: Pick<AuthModalDeps, "clipboard" | "showToast"> & { readonly view: () => AuthView }) {
  const copied = () => deps.showToast({ message: "Code copied to clipboard", variant: "info" })

  /** Copies a code that just appeared; a failure is recorded, because the code stays on screen. */
  function copyShown(userCode: string): void {
    void deps.clipboard.copy(userCode).then(copied).catch((err) => {
      log.info("device code clipboard copy failed", { error: errorMessage(err), errorDetail: errorDetail(err) })
    })
  }

  /** Copies the code that the device-code view shows, as the person asked. */
  function copyRequested(): void {
    const view = deps.view()
    if (view.kind !== "device-code" || view.userCode === undefined) return
    void deps.clipboard.copy(view.userCode).then(copied).catch((err) => deps.showToast({ message: `Copy failed: ${errorMessage(err)}`, variant: "error" }))
  }

  return { copyShown, copyRequested }
}
