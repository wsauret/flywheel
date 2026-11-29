import { createSignal } from "solid-js"
import { errorMessage } from "../../../../../../infra/diagnostics/error-message.js"
import { LOCAL_SERVER_COPY } from "../../../../../../protocol/client/auth/local-server-copy.js"
import type { ListModalKeyEvent } from "../../../../../components/modal/select/modal-list-keys.js"
import type { AuthRow, LocalServerDialog } from "../../../../../modals/auth/auth-modal-options.js"
import { createControlledTextEditor, SINGLE_LINE_TEXT_ENTRY_POLICY, type TextEditorPresentation } from "../../../../../terminal/keymap/text-entry.js"
import type { AuthModalDeps } from "../auth-modal-types.js"

/**
 * The terminal's Add local server and remove actions. Both are runtime mutations, so the runtime that serves the
 * session probes the server and writes flywheel.toml, and the provider list changes when the runtime republishes the
 * auth view. Opening the field asks the runtime for a server on a usual port and prefills it while the field is
 * still empty. The runtime cannot stop an add or a remove that it started, so the dialog cannot be cancelled while
 * one runs, and its outcome is always reported: in the dialog while it shows that request, else as a toast.
 */
export function createAuthModalLocalServer(deps: Pick<AuthModalDeps, "appService" | "showToast">) {
  const [dialog, setDialog] = createSignal<LocalServerDialog | undefined>(undefined)
  const [draft, setDraft] = createSignal("")
  const editor = createControlledTextEditor({ value: draft, setValue: (value) => { setDraft(value); clearFeedback() }, policy: SINGLE_LINE_TEXT_ENTRY_POLICY })
  let generation = 0

  /** An edit makes both the refusal and the found line stale: they describe an address that is no longer typed. */
  function clearFeedback(): void {
    const current = dialog()
    if (current?.kind !== "add" || (current.error === undefined && !current.found)) return
    setDialog({ kind: "add", phase: current.phase, found: false })
  }

  function open(): void {
    const opened = ++generation
    setDraft("")
    editor.resetEphemeralState()
    setDialog({ kind: "add", phase: "searching", found: false })
    void deps.appService.query({ type: "localProviderSuggestion" }).then(
      (suggestion) => {
        const current = dialog()
        if (opened !== generation || current?.kind !== "add") return
        const prefill = suggestion.address !== null && draft() === ""
        if (prefill) { setDraft(suggestion.address ?? ""); editor.resetEphemeralState() }
        setDialog({ ...current, phase: current.phase === "searching" ? "ready" : current.phase, found: prefill })
      },
      () => {
        const current = dialog()
        if (opened === generation && current?.kind === "add" && current.phase === "searching") setDialog({ ...current, phase: "ready" })
      },
    )
  }

  /** Asks before d removes a local server's row, healthy or misconfigured. Returns false for every other row. */
  function requestRemove(row: AuthRow | undefined): boolean {
    const id = row?.kind === "provider" ? row.option.localProviderId : undefined
    if (row?.kind !== "provider" || id === undefined) return false
    generation += 1
    setDialog({ kind: "remove", id, label: row.option.label, removing: false })
    return true
  }

  function close(): void {
    generation += 1
    setDialog(undefined)
  }

  /** Closes the dialog as the person asked, unless an add or a remove is running. */
  function cancel(): void {
    const current = dialog()
    if (current?.kind === "add" ? current.phase !== "checking" : current?.removing !== true) close()
  }

  async function submit(current: Extract<LocalServerDialog, { kind: "add" }>): Promise<void> {
    const submitted = ++generation
    setDialog({ kind: "add", phase: "checking", found: current.found })
    const failed = (error: string) => {
      if (submitted === generation) setDialog({ ...current, phase: "ready", error })
      else deps.showToast({ message: error, variant: "error" })
    }
    try {
      const result = await deps.appService.dispatch({ type: "auth.local.add", address: draft() })
      if (!result.ok) return failed(result.error)
      if (submitted === generation) close()
      deps.showToast({ message: `${LOCAL_SERVER_COPY.added(result.id, result.models.length)} at ${result.baseUrl}`, variant: "success" })
    } catch (err) {
      failed(errorMessage(err))
    }
  }

  async function remove(current: Extract<LocalServerDialog, { kind: "remove" }>): Promise<void> {
    const submitted = ++generation
    setDialog({ kind: "remove", id: current.id, label: current.label, removing: true })
    const failed = (error: string) => {
      if (submitted === generation) setDialog({ ...current, removing: false, error })
      else deps.showToast({ message: error, variant: "error" })
    }
    try {
      const result = await deps.appService.dispatch({ type: "auth.local.remove", id: current.id })
      if (!result.ok) return failed(result.error)
      if (submitted === generation) close()
      deps.showToast({ message: `Removed ${current.label}`, variant: "success" })
    } catch (err) {
      failed(errorMessage(err))
    }
  }

  /** Removes the entry that the open question names, once. */
  function confirmRemove(): void {
    const current = dialog()
    if (current?.kind === "remove" && !current.removing) void remove(current)
  }

  /** The dialog owns the keyboard while it is open. Returns false when it is closed. */
  function handleKey(event: ListModalKeyEvent): boolean {
    const current = dialog()
    if (current === undefined) return false
    if (current.kind === "remove") {
      event.preventDefault?.()
      const key = event.name.toLowerCase()
      if (key === "escape" || key === "n") cancel()
      else if (key === "y") confirmRemove()
      return true
    }
    if (current.phase === "checking") {
      event.preventDefault?.()
      return true
    }
    const result = editor.handleKey(event)
    if (result === "submit") void submit(current)
    else if (result === "cancel") cancel()
    else event.preventDefault?.()
    return true
  }

  function handlePaste(text: string): boolean {
    const current = dialog()
    if (current?.kind !== "add") return current !== undefined
    if (current.phase !== "checking") editor.handlePaste(text)
    return true
  }

  /** The field's text while the add dialog is open. */
  function presentation(): TextEditorPresentation | undefined {
    return dialog()?.kind === "add" ? editor.presentation() : undefined
  }

  return { dialog, open, requestRemove, confirmRemove, close, cancel, handleKey, handlePaste, presentation }
}
