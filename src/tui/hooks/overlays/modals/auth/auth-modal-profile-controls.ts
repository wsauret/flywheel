import type { Accessor } from "solid-js"
import type { RuntimeAuthProfileWriteScope } from "../../../../../protocol/auth/auth-profile-selection-protocol-types.js"
import type { RuntimeAuthView } from "../../../../../protocol/auth/auth-status-protocol-types.js"
import type { Held } from "../../../../../protocol/runtime/reading.js"
import type { RuntimeClient } from "../../../../../protocol/runtime/app-service-types.js"
import type { ListedProfile } from "../profile/auth-profile-deletion.js"
import { createProfileEdit, renameProfileEdit } from "../profile/auth-profile-edits.js"
import type { AuthView } from "../../../../modals/auth/auth-modal-options.js"

interface AuthModalProfileControlDeps {
  auth: Accessor<RuntimeAuthView | undefined>
  heldAuth: Accessor<Held<RuntimeAuthView>>
  appService: Pick<RuntimeClient, "dispatch">
  baseScope: () => RuntimeAuthProfileWriteScope
  setEditor: (view: Extract<AuthView, { kind: "profile-create-input" | "profile-rename-input" }>, draft: string) => void
  /** Asks before `profile`, one of `profiles`, is deleted. */
  askDeletion: (profile: ListedProfile, profiles: readonly ListedProfile[]) => void
}

/** The actions of the list's profile row. */
export function createAuthModalProfileControls(deps: AuthModalProfileControlDeps) {
  const editable = () => {
    const profile = deps.auth()?.profile
    return profile?.source === "environment" ? undefined : profile
  }
  const profileEditDeps = { auth: deps.heldAuth, appService: deps.appService }

  /** The action of `key` on the profile row, or undefined for a key without one. */
  function rowAction(key: string): (() => void) | undefined {
    const profile = editable()
    switch (key) {
      case "n": return () => { if (profile) deps.setEditor({ kind: "profile-create-input", scope: deps.baseScope() }, createProfileEdit(profileEditDeps).initialDraft()) }
      case "r": return () => { if (profile) deps.setEditor({ kind: "profile-rename-input", id: profile.id, label: profile.displayName }, renameProfileEdit(profileEditDeps, profile.id, profile.displayName).initialDraft()) }
      case "d": return () => { if (profile?.availableProfiles.some(({ id }) => id === profile.id)) deps.askDeletion(profile, profile.availableProfiles) }
      default: return undefined
    }
  }

  return { profileControlsAvailable: () => editable() !== undefined, rowAction }
}
