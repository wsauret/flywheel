import { batch, createMemo, createSignal, type Accessor } from "solid-js"
import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import type { RuntimeAuthView } from "../../../../../protocol/auth/auth-status-protocol-types.js"
import { currentOf, IDLE } from "../../../../../protocol/runtime/reading.js"
import type { AttachedRuntimeClient } from "../../../../../protocol/runtime/app-service-types.js"
import { asksRetry } from "../../../../components/modal/reading-retry.js"
import type { ListModalKeyEvent } from "../../../../components/modal/select/modal-list-keys.js"
import { profileSuccessor, type ProfileDeletionQuestion } from "../../../../modals/auth/profile-deletion-question.js"
import { createReading } from "../../../state/domains/create-reading.js"
import type { ShellServices } from "../../../state/shell-state.js"

/** One profile of the published list. */
export type ListedProfile = RuntimeAuthView["profile"]["availableProfiles"][number]

interface ProfileDeletion {
  /** The open question, or undefined when no deletion is asked. */
  readonly question: Accessor<ProfileDeletionQuestion | undefined>
  /** Whether a deletion runs. The runtime cannot stop one, so the question cannot be left meanwhile. */
  readonly deleting: Accessor<boolean>
  /** Opens the question about `profile`, one of `profiles`. `leave` returns to the place that asked, after Cancel or a deletion.
   *  Answers false, and opens nothing, while a deletion runs. */
  readonly ask: (profile: ListedProfile, profiles: readonly ListedProfile[], leave: () => void) => boolean
  /** The question owns the keyboard while it is open. */
  readonly handleKey: (event: ListModalKeyEvent) => void
  /** Forgets the question because its modal closed. */
  readonly dismiss: () => void
}

/** Deletes a profile after the person saw where its sessions move and confirmed it. One deletion runs at a time. */
export function createProfileDeletion(deps: {
  readonly appService: Pick<AttachedRuntimeClient, "dispatch" | "query" | "onLane">
  readonly showToast: ShellServices["showToast"]
}): ProfileDeletion {
  const [asked, setAsked] = createSignal<{ readonly id: string; readonly displayName: string; readonly others: readonly string[]; readonly leave: () => void }>()
  const [successorId, setSuccessorId] = createSignal<string>()
  const [choice, setChoice] = createSignal<ProfileDeletionQuestion["choice"]>("cancel")
  const [deleting, setDeleting] = createSignal(false)
  const [error, setError] = createSignal<string>()
  // Each question owns its reading, so a closed question reads nothing and never stands in for the next one.
  const preview = createMemo(() => {
    const id = asked()?.id
    return id === undefined ? undefined : createReading(deps.appService, () => ({ key: id, read: () => deps.appService.query({ type: "authProfileDeletionPreview", id }) }))
  })
  const heldPreview = (): ProfileDeletionQuestion["preview"] => preview()?.held() ?? IDLE

  function question(): ProfileDeletionQuestion | undefined {
    const current = asked()
    return current && { displayName: current.displayName, others: current.others, preview: heldPreview(), successorId: successorId(), choice: choice(), deleting: deleting(), error: error() }
  }

  function ask({ id, displayName }: ListedProfile, profiles: readonly ListedProfile[], leave: () => void): boolean {
    if (deleting()) return false
    batch(() => {
      setSuccessorId(undefined)
      setChoice("cancel")
      setError(undefined)
      setAsked({ id, displayName, others: profiles.filter((other) => other.id !== id).map((other) => other.displayName), leave })
    })
    return true
  }

  function dismiss(): void {
    setAsked(undefined)
  }

  function close(): void {
    const current = asked()
    dismiss()
    current?.leave()
  }

  /** Reads the preview again. The highlight returns to Cancel, so a second Enter never confirms a deletion. */
  function retry(): void {
    setChoice("cancel")
    void preview()?.refresh()
  }

  async function submit(): Promise<void> {
    const current = asked()
    const successor = profileSuccessor({ preview: heldPreview(), successorId: successorId() })
    if (current === undefined || successor === undefined || deleting()) return
    setDeleting(true)
    const failed = (message: string): void => {
      setDeleting(false)
      if (asked() === current) setError(message)
      else deps.showToast({ message, variant: "error" })
    }
    try {
      const result = await deps.appService.dispatch({ type: "auth.profile.delete", scope: { kind: "defaults" }, id: current.id, successorId: successor })
      if (result === undefined) { failed("Profile deletion returned no result"); return }
      if ("ok" in result && result.ok === false) { failed(result.error); return }
      setDeleting(false)
      if ("warning" in result && typeof result.warning === "string") deps.showToast({ message: result.warning, variant: "warning", duration: 8000 })
      else deps.showToast({ message: `Profile ${current.displayName} deleted`, variant: "success" })
      if (asked() === current) close()
    } catch (cause) {
      failed(errorMessage(cause))
    }
  }

  function chooseSuccessor(step: 1 | -1): void {
    const value = currentOf(heldPreview())?.value
    if (value?.kind !== "choose" || value.candidates.length === 0) return
    const { candidates } = value
    const index = candidates.findIndex(({ id }) => id === successorId())
    setSuccessorId(candidates[(index + (step === 1 ? 1 : candidates.length - 1)) % candidates.length]?.id)
  }

  function handleKey(event: ListModalKeyEvent): void {
    const held = heldPreview()
    const name = event.name.toLowerCase()
    event.preventDefault?.()
    if (deleting()) return
    if (asksRetry(event, held)) { retry(); return }
    switch (name) {
      case "escape": close(); return
      case "up": chooseSuccessor(-1); return
      case "down": chooseSuccessor(1); return
      case "left":
      case "right":
      case "tab":
        // Nothing can be confirmed before the preview, so the highlight stays on Cancel.
        if (held.kind === "ready" || held.kind === "failed") setChoice(choice() === "confirm" ? "cancel" : "confirm")
        return
      case "enter":
      case "return":
        if (choice() === "cancel") close()
        else if (held.kind === "failed") retry()
        else void submit()
    }
  }

  return { question, deleting, ask, handleKey, dismiss }
}
