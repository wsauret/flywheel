import { Redacted } from "effect"
import { createSignal } from "solid-js"
import { errorMessage } from "../../../../../../infra/diagnostics/error-message.js"
import type { RuntimeAuthProfileView } from "../../../../../../protocol/auth/auth-status-protocol-types.js"
import { SERVER_COPY } from "../../../../../../protocol/client/auth/server-copy.js"
import type { ListModalKeyEvent } from "../../../../../components/modal/select/modal-list-keys.js"
import type { AuthRow, ServerDialog } from "../../../../../modals/auth/auth-modal-options.js"
import { createControlledTextEditor, maskedPresentation, SINGLE_LINE_TEXT_ENTRY_POLICY, type TextEditorPresentation } from "../../../../../terminal/keymap/text-entry.js"
import type { AuthModalDeps } from "../auth-modal-types.js"

interface AuthModalServerDeps extends Pick<AuthModalDeps, "appService" | "showToast"> {
  /** The profile that the list shows, which receives a server's key. */
  readonly profile: () => RuntimeAuthProfileView | undefined
  /** Moves the list cursor to the row of a server that was added. */
  readonly focusServer: (id: string) => void
}

/**
 * The terminal's Add server and remove actions. Both are runtime mutations, so the runtime that serves the session
 * probes the server, writes flywheel.toml, and stores the key, and the provider list changes when the runtime
 * republishes the auth view. Opening the dialog asks the runtime for a server on a usual port and prefills the
 * address while it is still empty. When the runtime says that the server needs a key, the same dialog asks for it and
 * adds the same address again. The runtime cannot stop an add or a remove that it started, so the dialog cannot be
 * cancelled while one runs, and its outcome is always reported: in the dialog while it shows that request, else as a
 * toast.
 */
export function createAuthModalServer(deps: AuthModalServerDeps) {
  const [dialog, setDialog] = createSignal<ServerDialog | undefined>(undefined)
  const [address, setAddress] = createSignal("")
  const [key, setKey] = createSignal("")
  const addressEditor = createControlledTextEditor({ value: address, setValue: (value) => { setAddress(value); clearFeedback() }, policy: SINGLE_LINE_TEXT_ENTRY_POLICY })
  const keyEditor = createControlledTextEditor({ value: key, setValue: (value) => { setKey(value); clearFeedback() }, policy: SINGLE_LINE_TEXT_ENTRY_POLICY, history: "disabled" })
  let generation = 0

  /** An edit makes the refusal and the found line stale: they describe a text that is no longer typed. */
  function clearFeedback(): void {
    const current = dialog()
    if (current?.kind === "address" && (current.error !== undefined || current.found)) setDialog({ kind: "address", phase: current.phase, found: false })
    else if (current?.kind === "key" && current.answer !== undefined) setDialog({ ...current, answer: undefined })
  }

  /** The key leaves memory as soon as no field shows it. */
  function clearKey(): void {
    setKey("")
    keyEditor.resetEphemeralState()
  }

  function open(): void {
    const opened = ++generation
    setAddress("")
    addressEditor.resetEphemeralState()
    setDialog({ kind: "address", phase: "searching", found: false })
    void deps.appService.query({ type: "serverSuggestion" }).then(
      (suggestion) => {
        const current = dialog()
        if (opened !== generation || current?.kind !== "address") return
        const prefill = suggestion.address !== null && address() === ""
        if (prefill) {
          setAddress(suggestion.address ?? "")
          addressEditor.resetEphemeralState()
          // Selected, so that another address replaces the suggestion as the person types it.
          addressEditor.setSelection(0, address().length)
        }
        setDialog({ ...current, phase: current.phase === "searching" ? "ready" : current.phase, found: prefill })
      },
      () => {
        const current = dialog()
        if (opened === generation && current?.kind === "address" && current.phase === "searching") setDialog({ ...current, phase: "ready" })
      },
    )
  }

  /** Asks before d removes a server's entry. Returns false for every row whose entry the runtime would keep, such as a
   *  server with a stored key, where d disconnects. */
  function requestRemove(row: AuthRow | undefined): boolean {
    const server = row?.kind === "provider" ? row.option.server : undefined
    if (row?.kind !== "provider" || server?.removable !== true) return false
    generation += 1
    setDialog({ kind: "remove", server: { id: server.id, section: server.section }, label: row.option.label, removing: false })
    return true
  }

  function close(): void {
    generation += 1
    clearKey()
    setDialog(undefined)
  }

  /** Whether the dialog waits for the runtime, which cannot stop what it started. */
  function busy(current: ServerDialog): boolean {
    switch (current.kind) {
      case "address": return current.phase === "checking"
      case "key": return current.checking
      case "added": return false
      case "remove": return current.removing
    }
  }

  /** Leaves the dialog as the person asked, unless an add or a remove is running. */
  function leave(): void {
    const current = dialog()
    if (current === undefined || busy(current)) return
    close()
    if (current.kind === "added") deps.focusServer(current.id)
  }

  /** Returns from the key to the typed address. The key goes, because it belongs to the server that asked for it. */
  function backToAddress(): void {
    clearKey()
    setDialog({ kind: "address", phase: "ready", found: false })
  }

  async function add(current: Extract<ServerDialog, { kind: "address" | "key" }>): Promise<void> {
    const submitted = ++generation
    const profile = current.kind === "key" ? current.profile : deps.profile()
    const credential = current.kind === "key" ? { apiKey: Redacted.make(key()), profileId: current.profile.id } : undefined
    setDialog(current.kind === "key" ? { ...current, checking: true } : { kind: "address", phase: "checking", found: current.found })
    const failed = (error: string) => {
      if (submitted !== generation) deps.showToast({ message: error, variant: "error" })
      else if (current.kind === "key") setDialog({ ...current, answer: { text: error, problem: true } })
      else setDialog({ ...current, phase: "ready", error })
    }
    try {
      const result = await deps.appService.dispatch({ type: "auth.server.add", address: address(), ...credential })
      if (result.ok) {
        if (submitted !== generation) {
          deps.showToast({ message: `${SERVER_COPY.added(result.id, result.models.length)} at ${result.baseUrl}`, variant: "success" })
          return
        }
        clearKey()
        setDialog({ kind: "added", id: result.id, baseUrl: result.baseUrl, models: result.models })
      } else if (result.needsKey === true && profile !== undefined && submitted === generation) {
        clearKey()
        setDialog({ kind: "key", address: address().trim(), profile: { id: profile.id, displayName: profile.displayName }, checking: false, answer: { text: result.error, problem: credential !== undefined } })
      } else failed(result.error)
    } catch (err) {
      failed(errorMessage(err))
    }
  }

  async function remove(current: Extract<ServerDialog, { kind: "remove" }>): Promise<void> {
    const submitted = ++generation
    setDialog({ ...current, removing: true, error: undefined })
    const failed = (error: string) => {
      if (submitted === generation) setDialog({ ...current, removing: false, error })
      else deps.showToast({ message: error, variant: "error" })
    }
    try {
      const result = await deps.appService.dispatch({ type: "auth.server.remove", ...current.server })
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
    const name = event.name.toLowerCase()
    if (busy(current)) event.preventDefault?.()
    else if (current.kind === "remove") {
      event.preventDefault?.()
      if (name === "escape" || name === "n") leave()
      else if (name === "y") confirmRemove()
    } else if (current.kind === "added") {
      event.preventDefault?.()
      if (name === "escape" || name === "enter" || name === "return") leave()
    } else if (current.kind === "key" && name === "left" && key() === "") {
      // The left arrow moves through a typed key, and goes back from an empty field.
      event.preventDefault?.()
      backToAddress()
    } else {
      const result = (current.kind === "key" ? keyEditor : addressEditor).handleKey(event)
      if (result === "submit") void add(current)
      else if (result === "cancel") leave()
      else event.preventDefault?.()
    }
    return true
  }

  function handlePaste(text: string): boolean {
    const current = dialog()
    if (current === undefined) return false
    if (current.kind === "address" && !busy(current)) addressEditor.handlePaste(text)
    else if (current.kind === "key" && !busy(current)) keyEditor.handlePaste(text)
    return true
  }

  /** The text of the field that the dialog shows. A key is masked here, so no view ever holds it. */
  function presentation(): TextEditorPresentation | undefined {
    switch (dialog()?.kind) {
      case "address": return addressEditor.presentation()
      case "key": return maskedPresentation(keyEditor.presentation())
      default: return undefined
    }
  }

  return { dialog, open, requestRemove, confirmRemove, close, leave, handleKey, handlePaste, presentation }
}
