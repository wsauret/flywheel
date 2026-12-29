import { currentOf } from "../../../../../src/protocol/client/runtime/reading/reading.js"
import { createEffect, createMemo, createSignal, on, onCleanup, onMount, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import type { RuntimeAuthProfileView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { RuntimeAuthProfileDeletionPreview, RuntimeAuthProfileMutation, RuntimeAuthProfileWriteScope } from "../../../../../src/protocol/auth/auth-profile-selection-protocol-types.js"
import { chatScopeChoices } from "../../../../../src/protocol/client/format.js"
import { summaryOf } from "../../../client/session/view-state.js"
import { settingKeys } from "../../../client/settings-actions.js"
import { actionKey } from "../../../client/action-key.js"
import { describeFailure } from "../../../client/format/failure-message.js"
import { useClient } from "../../client-context.js"
import { Sheet, SheetLoading, SheetRow } from "../sheet.js"
import { SheetField } from "../controls.js"
import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"

type ProfileChoice = { kind: "select"; id: string } | { kind: "create"; displayName: string }

const DEFAULTS = { kind: "defaults" } as const

type DeletionConfirmation = { id: string; displayName: string } & (
  | { phase: "loading"; preview?: never; successorId?: never; error?: never }
  | { phase: "preview-error"; error: string; preview?: never; successorId?: never }
  | { phase: "ready" | "deleting"; preview: RuntimeAuthProfileDeletionPreview; successorId?: string; error?: string }
)

/** Active profile and Manage profiles have separate entries. Creating a profile also selects it, so both entries ask where to apply a selection. */
export function ProfilesSheet() {
  const client = useClient()
  const sessionId = createMemo(() => client.state().sessionId)
  const profile = (): RuntimeAuthProfileView | undefined => currentOf(client.state().authStatus)?.value.auth.profile
  const defaults = () => sessionId() === undefined ? profile() : client.state().defaultAuthStatus?.auth.profile
  const switching = () => client.sheetFocus()?.kind === "pick-profile" || client.sheetFocus()?.kind === "switch-profile"
  const locked = () => defaults()?.source === "environment" || profile()?.source === "environment"
  const workflow = () => summaryOf(client.state(), sessionId())?.kind === "workflow-agent"
  const scopes = createMemo(() => chatScopeChoices(sessionId()))
  const mark = (id: string) => {
    const chat = sessionId() !== undefined && profile()?.id === id
    if (defaults()?.id === id) return chat ? "This session · New sessions" : "New sessions"
    return chat ? "This session" : undefined
  }
  const [choice, setChoice] = createSignal<ProfileChoice>()
  const selected = () => {
    const current = choice()
    return current?.kind === "create" ? current.displayName : profile()?.availableProfiles.find(item => item.id === current?.id)?.displayName
  }
  const ready = createMemo(() => profile() !== undefined && defaults() !== undefined)
  createEffect(on([client.sheetFocus, ready, sessionId], ([intent, loaded]) => {
    const name = intent?.kind === "switch-profile" ? intent.name.trim().toLowerCase() : undefined
    const match = loaded && name ? profile()?.availableProfiles.find(item => item.displayName.toLowerCase() === name) : undefined
    setChoice(match ? { kind: "select", id: match.id } : undefined)
  }))
  /** Which profile to delete is a second list, shown in place of the first. */
  const [deleting, setDeleting] = createSignal(false)
  let restoreFocus: ProfileChoice | undefined
  const back = () => {
    restoreFocus = choice()
    setDeleting(false)
    setChoice(undefined)
  }
  const focusOnMount = (element: HTMLElement) => onMount(() => element.focus())
  const restoreRow = (element: HTMLElement, id?: string) => {
    if (!restoreFocus || (restoreFocus.kind === "select" ? restoreFocus.id : undefined) !== id) return
    restoreFocus = undefined
    focusOnMount(element)
  }
  const [confirmation, setConfirmation] = createSignal<DeletionConfirmation>()
  // Cancel takes focus when the confirmation changes phase. Choosing a
  // successor rewrites the confirmation in the same phase, and `on` would
  // rerun for it and pull focus off the choice; the memo passes on only a
  // new phase.
  const confirmationPhase = createMemo(() => confirmation()?.phase)
  const pending = () => confirmation()?.phase === "deleting"
  let attempt = 0
  onCleanup(() => { attempt++ })

  const failed = (verb: string) => (cause: unknown) => client.report("warning", `Flywheel could not ${verb}: ${describeFailure(cause)}`)
  const mutate = async (command: RuntimeAuthProfileMutation, success?: string) => {
    const result = await client.connection.dispatch(command)
    if ("ok" in result && !result.ok) throw new Error(result.error)
    const warning = "warning" in result ? result.warning : undefined
    if (warning !== undefined) client.report("warning", warning)
    else if (success !== undefined) client.report("info", success)
  }
  const deletionDetail = () => {
    const preview = confirmation()?.preview
    const destination = preview?.kind === "automatic" ? `Sessions will move to ${preview.successor.displayName}. ` : preview?.kind === "fresh-default" ? "A fresh Default will be created. Sessions will move to it. " : ""
    return `${destination}Credentials and profile settings will be removed.`
  }
  const deletionCandidates = () => {
    const preview = confirmation()?.preview
    return preview?.kind === "choose" ? preview.candidates : undefined
  }

  // Each row works from its tap, or from its dialog's answer, until the
  // runtime answers the change.
  const createKey = actionKey("profile-create")
  const renameKey = (id: string) => actionKey("profile-rename", id)
  const create = async () => {
    const owner = sessionId()
    const name = await client.prompt({ title: "New profile", detail: "Choose where to use the new profile next.", placeholder: "Name", confirmLabel: "Continue", validate: value => value.trim() ? undefined : "A profile needs a name." })
    if (name !== undefined && owner === sessionId()) setChoice({ kind: "create", displayName: name.trim() })
  }
  const working = (scope: RuntimeAuthProfileWriteScope) => {
    const current = choice()
    return client.actions.working(current?.kind === "select"
      ? settingKeys({ kind: "set-profile", profileId: current.id, scope }).write
      : createKey)
  }
  const apply = async (scope: RuntimeAuthProfileWriteScope) => {
    const current = choice()
    if (!current || !selected() || locked()) return
    if (current.kind === "select") {
      const result = await client.actions.applySetting({ kind: "set-profile", profileId: current.id, scope })
      if (result.kind !== "applied") return
    } else {
      const saved = await client.actions.run(createKey, () => mutate({ type: "auth.profile.create", scope, displayName: current.displayName }, `Created the ${current.displayName} profile. Connect a provider to it next.`), failed("create the profile"))
      if (!saved) return
    }
    if (choice() === current) back()
  }
  const scopeDetail = (scope: RuntimeAuthProfileWriteScope) => {
    if (scope.kind === "defaults") return `Currently ${defaults()?.displayName}`
    const subject = workflow() ? "This workflow and its agents" : "This session"
    return scope.kind === "session" ? `${subject} currently uses ${profile()?.displayName}` : `${subject} and new sessions`
  }

  const remove = (id: string, displayName: string) => {
    if (pending() || profile()?.source === "environment") return
    const owner = ++attempt
    setConfirmation({ id, displayName, phase: "loading" })
    const run = async () => {
      try {
        const preview = await client.connection.query({ type: "authProfileDeletionPreview", id })
        if (owner === attempt) setConfirmation({ id, displayName, phase: "ready", preview })
      } catch (cause) {
        if (owner === attempt) setConfirmation({ id, displayName, phase: "preview-error", error: describeFailure(cause) })
      }
    }
    void run()
  }
  const cancelDelete = () => {
    if (pending()) return
    attempt++
    setConfirmation(undefined)
    setDeleting(false)
  }
  const submitDelete = async () => {
    const current = confirmation()
    if (current?.phase !== "ready") return
    const preview = current.preview
    const successorId = preview.kind === "fresh-default" ? null : preview.kind === "automatic" ? preview.successor.id : current.successorId
    if (successorId === undefined) return
    setConfirmation({ ...current, phase: "deleting" })
    try {
      await mutate({ type: "auth.profile.delete", scope: DEFAULTS, id: current.id, successorId })
      setConfirmation(undefined)
      setDeleting(false)
    } catch (cause) {
      setConfirmation({ ...current, error: describeFailure(cause) })
    }
  }

  return (
    <Sheet
      title={confirmation() ? "Delete profile" : deleting() ? "Delete which profile?" : switching() ? KERNEL_COMMAND_NAMES.profile : "Manage profiles"}
      onClose={() => confirmation() ? cancelDelete() : client.closeSheet()}
      onBack={(deleting() && !confirmation()) || selected() ? back : undefined}
    >
      <Show when={confirmation()} fallback={
      <Show when={ready() && profile()} fallback={<SheetLoading />}>
        {(current) => (
          <Show when={deleting()} fallback={
            <Show when={!locked()} fallback={<SheetRow label={`Profile changes are locked · ${defaults()?.displayName}`} detail="Unset FLYWHEEL_AUTH_PROFILE to create, switch, rename, or delete profiles." />}>
              <Show when={selected()} fallback={
                <Show when={switching()} fallback={
                  <>
                    <SheetRow label="New profile…" detail="Create and select a separate set of credentials" rowRef={restoreRow}
                      onClick={() => { void create().catch(failed("create the profile")) }} />
                    <div class="sheet-section">Rename a profile</div>
                    <Key each={current().availableProfiles} by="id">{owner => (
                      <SheetRow label="Profile name" mark={mark(owner().id)}>
                        <SheetField label="Profile name" value={owner().displayName}
                          working={client.actions.working(renameKey(owner().id))}
                          validate={value => value.trim() ? undefined : "A profile needs a name."}
                          onCommit={name => { const id = owner().id; return client.actions.run(renameKey(id), () => mutate({ type: "auth.profile.rename", scope: DEFAULTS, id, displayName: name.trim() }), failed("rename the profile")) }} />
                      </SheetRow>
                    )}</Key>
                    <SheetRow label="Delete a profile…" detail="Its stored credentials go with it" tone="warn" onClick={() => setDeleting(true)} />
                  </>
                }>
                  <Key each={current().availableProfiles} by="id">{candidate => (
                    <SheetRow label={candidate().displayName}
                      mark={mark(candidate().id)}
                      rowRef={element => restoreRow(element, candidate().id)}
                      onClick={() => setChoice({ kind: "select", id: candidate().id })} />
                  )}</Key>
                </Show>
              }>
                {name => <>
                  <SheetRow label={choice()?.kind === "create" ? `Create and use ${name()}` : `Use ${name()}`} />
                  <Show when={defaults()?.source === "project"}>
                    <div class="sheet-problem">New sessions in this project always use {defaults()?.displayName}.</div>
                  </Show>
                  <Key each={scopes()} by={item => item.scope.kind}>{(item, index) => (
                    <SheetRow label={item().label} detail={scopeDetail(item().scope)} working={working(item().scope)}
                      rowRef={element => { if (index() === 0) focusOnMount(element) }}
                      onClick={() => { void apply(item().scope).catch(failed("select the profile")) }} />
                  )}</Key>
                </>}
              </Show>
            </Show>
          }>
            <Key each={current().availableProfiles} by="id">
              {(candidate) => <SheetRow label={candidate().displayName} onClick={() => remove(candidate().id, candidate().displayName)} />}
            </Key>
          </Show>
        )}
      </Show>
      }>
        {(current) => <>
          <SheetRow label={`Delete ${current().displayName}?`} detail={deletionDetail()} />
          <Show when={deletionCandidates()}>{(candidates) =>
            <label class="sheet-section">Move sessions to
              <select class="sheet-input" required disabled={pending()} value={current().successorId ?? ""} onChange={(event) => {
                const view = confirmation()
                if (view?.phase === "ready") setConfirmation({ ...view, successorId: event.currentTarget.value })
              }}>
                <option value="" disabled>Choose a profile</option>
                <Key each={candidates()} by="id">{(candidate) => <option value={candidate().id}>{candidate().displayName}</option>}</Key>
              </select>
            </label>
          }</Show>
          <Show when={current().phase === "loading"}><SheetLoading /></Show>
          <Show when={current().error}><SheetRow label={current().error} tone="error" /></Show>
          <Show when={!pending()} fallback={<div class="sheet-section" role="status">Deleting...</div>}>
            <button class="ghost-text" ref={(button) => createEffect(on(confirmationPhase, () => button.focus()))} onClick={cancelDelete}>Cancel</button>
            <Show when={current().phase !== "preview-error"} fallback={<button class="ghost-text" onClick={() => remove(current().id, current().displayName)}>Retry</button>}>
              <button class="ghost-text" disabled={current().phase !== "ready" || (current().preview?.kind === "choose" && !current().successorId)} onClick={() => { void submitDelete() }}>Delete</button>
            </Show>
          </Show>
        </>}
      </Show>
    </Sheet>
  )
}
