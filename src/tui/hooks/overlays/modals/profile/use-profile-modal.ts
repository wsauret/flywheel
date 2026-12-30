import { batch, createMemo, createSignal, type Accessor, type JSX } from "solid-js"
import { chatScopeChoices } from "../../../../../protocol/client/format.js"
import type { AuthProfileSelection } from "./auth-profile-selection.js"
import type { RuntimeAuthView } from "../../../../../protocol/auth/auth-status-protocol-types.js"
import { currentOf, shownOf, type Held } from "../../../../../protocol/runtime/reading.js"
import type { AttachedRuntimeClient } from "../../../../../protocol/runtime/app-service-types.js"
import { authSource } from "../../../state/create-auth-status-cache.js"
import { createLiveReading } from "../../../state/domains/create-reading.js"
import { asksRetry } from "../../../../components/modal/reading-retry.js"
import { createKeyedListSelection } from "../../../../components/modal/select/create-keyed-list-selection.js"
import { createListModalKeys } from "../../../../components/modal/select/modal-list-keys.js"
import { flattenWithCategories } from "../../../../components/modal/select/modal-select-helpers.js"
import { AUTH_CONTROL_COPY } from "../../../../components/modal/modal-copy.js"
import type { ProfileModalResult } from "../../../../modals/auth/profile-modal-types.js"
import type { ModalContext, ModalHandle } from "../../../../components/modal-stack.js"
import type { ShellServices } from "../../../state/shell-state.js"

interface ProfileModalDeps {
  /** The runtime's effective-profile projection; the modal holds no selection of its own. */
  auth: Accessor<Held<RuntimeAuthView>>
  /** Reads the auth again, for Retry. */
  refreshAuth: () => void
  appService: Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane">
  authProfileSelection: AuthProfileSelection
  modal: ModalContext
  renderModal: () => JSX.Element
  showToast: ShellServices["showToast"]
}

export interface ProfileModalHook {
  profileModalResult: Accessor<ProfileModalResult>
  profileModalCursor: Accessor<number>
  /** The active profile id; the modal marks its row as current. */
  profileModalCurrent: Accessor<string | undefined>
  /** An exact display-name match goes straight to scope selection. Authentication stacks the picker above its own view. */
  openProfileSwitcher: (arg?: string, nested?: boolean) => void
  selectProfileRow: (rowIndex: number) => void
}

export function useProfileModal(deps: ProfileModalDeps): ProfileModalHook {
  const [targetId, setTargetId] = createSignal<string>()
  const [open, setOpen] = createSignal(false)
  let entry: ModalHandle | undefined
  const shownProfile = () => shownOf(deps.auth())?.profile
  const defaults = createLiveReading(() => open() && deps.authProfileSelection.scope().kind === "session" ? authSource(deps.appService, { kind: "defaults" }) : undefined)

  const choices = createMemo(() => {
    const scope = deps.authProfileSelection.scope()
    return chatScopeChoices(scope.kind === "session" ? scope.sessionId : undefined)
  })

  const result = createMemo<ProfileModalResult>(() => {
    const profile = shownProfile()
    const hasChat = deps.authProfileSelection.scope().kind === "session"
    const newSessions = hasChat ? shownOf(defaults.held())?.profile : profile
    const profiles = profile?.availableProfiles ?? []
    const selectedId = targetId()
    const target = profiles.find(item => item.id === selectedId)
    if (!target) {
      return flattenWithCategories(profiles.map(({ id, displayName }) => {
        const uses = [hasChat && id === profile?.id && "This session", id === newSessions?.id && "New sessions"].filter(Boolean).join(" · ")
        return { id, title: displayName, value: id, ...(uses ? { rightDetail: uses } : {}) }
      }), false)
    }
    const binding = profile?.projectBinding
    const pinned = profiles.find(item => item.id === binding)?.displayName ?? binding
    return {
      ...flattenWithCategories(choices().map(({ scope, label }) => {
        const current = scope.kind === "session" ? profile : scope.kind === "defaults" ? newSessions : undefined
        return { id: scope.kind, title: label, value: scope.kind, ...(current ? { rightDetail: `Currently ${current.displayName}` } : {}) }
      }), false),
      scopeFor: target.displayName,
      ...(pinned ? { warning: `New sessions in this project always use ${pinned}.` } : {}),
    }
  })

  // A profile can have the id of a scope, so the key says which of the two pages holds the row.
  const pageKey = (scopes: boolean, id: string) => `${scopes ? "scope" : "profile"}:${id}`
  const selection = createKeyedListSelection(() => {
    const { rows, scopeFor } = result()
    return rows.map((row) => pageKey(scopeFor !== undefined, row.id))
  }, {
    initial: () => {
      const profile = shownProfile()
      return profile && pageKey(false, profile.id)
    },
  })

  function showProfiles(currentId?: string): void {
    batch(() => {
      setTargetId(undefined)
      selection.choose(currentId === undefined ? undefined : pageKey(false, currentId))
    })
  }

  function showScopes(id: string): void {
    batch(() => {
      setTargetId(id)
      selection.select(0)
    })
  }

  function locked(profile: RuntimeAuthView["profile"] | undefined): boolean {
    if (profile?.source !== "environment") return false
    deps.showToast({ message: `${AUTH_CONTROL_COPY.environmentProfile}: ${profile.displayName}`, variant: "warning" })
    return true
  }

  function openProfileSwitcher(arg?: string, nested = false): void {
    const profile = currentOf(deps.auth())?.value.profile
    if (locked(profile)) return
    const wanted = arg?.trim().toLowerCase()
    const match = wanted ? profile?.availableProfiles.find(item => item.displayName.toLowerCase() === wanted) : undefined
    if (match) showScopes(match.id)
    else showProfiles()
    const options = { onKey: handleKey, onClose: () => setOpen(false) }
    entry = nested ? deps.modal.push(deps.renderModal, options) : deps.modal.replace(deps.renderModal, options)
    setOpen(true)
  }

  function selectProfileRow(rowIndex: number): void {
    const { rows, scopeFor } = result()
    const row = rows[rowIndex]
    const profile = currentOf(deps.auth())?.value.profile
    if (!profile || row?.kind !== "option" || !selection.claim(rowIndex) || locked(profile)) return
    const id = targetId()
    if (scopeFor === undefined || id === undefined) {
      showScopes(row.option.value)
      return
    }
    const choice = choices()[rowIndex]
    if (!choice) return
    entry?.close()
    void deps.authProfileSelection.select(id, scopeFor, choice.scope)
  }

  const handleKey = createListModalKeys({
    rows: () => result().rows,
    cursor: selection.cursor,
    setCursor: selection.select,
    onSelect: selectProfileRow,
    onClose: () => deps.modal.clear(),
    extra: (evt) => {
      if (asksRetry(evt, deps.auth())) { evt.preventDefault?.(); deps.refreshAuth(); return true }
      if (evt.name.toLowerCase() !== "left") return false
      evt.preventDefault?.()
      const id = targetId()
      if (id === undefined) entry?.close()
      else showProfiles(id)
      return true
    },
  })

  return {
    profileModalResult: result,
    profileModalCursor: selection.cursor,
    profileModalCurrent: () => result().scopeFor === undefined ? shownProfile()?.id : undefined,
    openProfileSwitcher,
    selectProfileRow,
  }
}
