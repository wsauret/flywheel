import { currentOf, hold, IDLE, keepEqual, readingOf, shownOf, standsIn, type Held } from "../../../../../src/protocol/runtime/reading.js"
import { createEffect, createMemo, createSignal, on, onMount, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import type { RuntimeAuthProfileView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { RuntimeAuthProfileDeletionPreview, RuntimeAuthProfileMutation, RuntimeAuthProfileWriteScope } from "../../../../../src/protocol/auth/auth-profile-selection-protocol-types.js"
import { chatScopeChoices } from "../../../../../src/protocol/client/format.js"
import { summaryOf } from "../../../client/session/view-state.js"
import { settingKeys } from "../../../client/settings-actions.js"
import { actionKey } from "../../../client/action-key.js"
import { createReading } from "../../../client/reading/create-reading.js"
import { describeFailure } from "../../../client/format/failure-message.js"
import { useClient, type WebSheetFocus } from "../../client-context.js"
import { ReadingView, Sheet, SheetRow } from "../sheet.js"
import { SheetField } from "../controls.js"
import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"

type ProfileChoice = { kind: "select"; id: string } | { kind: "create"; displayName: string }

const candidatesOf = (effect: RuntimeAuthProfileDeletionPreview) => effect.kind === "choose" ? effect.candidates : []

const DEFAULTS = { kind: "defaults" } as const

/** The profile of the shown chat and that of new sessions, which are one without a chat. */
interface Profiles {
  readonly chat: RuntimeAuthProfileView
  readonly defaults: RuntimeAuthProfileView
}

/** The profile to delete, and why its last delete was refused. */
interface DeletionConfirmation {
  readonly id: string
  readonly displayName: string
  readonly successorId?: string
  readonly deleting?: true
  readonly error?: string
}

/** Active profile and Manage profiles have separate entries. Creating a profile also selects it, so both entries ask where to apply a selection. */
export function ProfilesSheet() {
  const client = useClient()
  const sessionId = createMemo(() => client.state().sessionId)
  const held = createMemo<Held<Profiles>>((previous) => {
    const { authStatus, defaultAuthStatus } = client.state()
    const scope = sessionId() ?? "defaults"
    const chat = readingOf(authStatus)
    const defaults = sessionId() === undefined ? chat : defaultAuthStatus
    if (chat.kind !== "ready") return hold(previous, scope, chat)
    if (defaults.kind !== "ready") return hold(previous, scope, defaults)
    const value = keepEqual(shownOf(previous), { chat: chat.value.auth.profile, defaults: defaults.value.auth.profile })
    return hold(previous, scope, { kind: "ready", value, newer: chat.newer ?? defaults.newer })
  }, IDLE)
  /** The last chat's profile stands in, so a selection waits. Names and deletions belong to no chat. */
  const waiting = () => standsIn(held())
  const profile = () => shownOf(held())?.chat
  const defaults = () => shownOf(held())?.defaults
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
  // Each request is answered once, when the profiles are known. A later change of the chat keeps what the person chose.
  const asked = createMemo<WebSheetFocus | undefined>((last) => currentOf(held()) ? client.sheetFocus() : last)
  createEffect(on(asked, (intent) => {
    const name = intent?.kind === "switch-profile" ? intent.name.trim().toLowerCase() : undefined
    const match = name ? profile()?.availableProfiles.find(item => item.displayName.toLowerCase() === name) : undefined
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
  const pending = () => confirmation()?.deleting === true
  const preview = createReading<RuntimeAuthProfileDeletionPreview>(client.connection, () => {
    const id = confirmation()?.id
    return id === undefined ? undefined : { key: id, read: () => client.connection.query({ type: "authProfileDeletionPreview", id }) }
  })

  const failed = (verb: string) => (cause: unknown) => client.report("warning", `Flywheel could not ${verb}: ${describeFailure(cause)}`)
  const mutate = async (command: RuntimeAuthProfileMutation, success?: string) => {
    const result = await client.connection.dispatch(command)
    if ("ok" in result && !result.ok) throw new Error(result.error)
    const warning = "warning" in result ? result.warning : undefined
    if (warning !== undefined) client.report("warning", warning)
    else if (success !== undefined) client.report("info", success)
  }
  const deletionDetail = () => {
    const effect = shownOf(preview.held())
    const destination = effect?.kind === "automatic" ? `Sessions will move to ${effect.successor.displayName}. ` : effect?.kind === "fresh-default" ? "A fresh Default will be created. Sessions will move to it. " : ""
    return `${destination}Credentials and profile settings will be removed.`
  }
  /** Where the sessions go, or undefined until the preview answers and a needed choice is made. */
  const successor = (): { readonly id: string | null } | undefined => {
    const effect = currentOf(preview.held())?.value
    if (effect === undefined) return undefined
    if (effect.kind === "fresh-default") return { id: null }
    const id = effect.kind === "automatic" ? effect.successor.id : confirmation()?.successorId
    return id === undefined ? undefined : { id }
  }

  // Each row works from its tap, or from its dialog's answer, until the
  // runtime answers the change.
  const createKey = actionKey("profile-create")
  const renameKey = (id: string) => actionKey("profile-rename", id)
  const create = async () => {
    const name = await client.prompt({ title: "New profile", detail: "Choose where to use the new profile next.", placeholder: "Name", confirmLabel: "Continue", validate: value => value.trim() ? undefined : "A profile needs a name." })
    if (name !== undefined) setChoice({ kind: "create", displayName: name.trim() })
  }
  const working = (scope: RuntimeAuthProfileWriteScope) => {
    const current = choice()
    return client.actions.working(current?.kind === "select"
      ? settingKeys({ kind: "set-profile", profileId: current.id, scope }).write
      : createKey)
  }
  const apply = async (scope: RuntimeAuthProfileWriteScope) => {
    const current = choice()
    if (!current || !selected() || locked() || waiting()) return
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
    setConfirmation({ id, displayName })
  }
  const cancelDelete = () => {
    if (pending()) return
    setConfirmation(undefined)
    setDeleting(false)
  }
  const submitDelete = async () => {
    const current = confirmation()
    const receiver = successor()
    if (current === undefined || receiver === undefined || pending()) return
    const { error: _refused, ...target } = current
    setConfirmation({ ...target, deleting: true })
    try {
      await mutate({ type: "auth.profile.delete", scope: DEFAULTS, id: current.id, successorId: receiver.id })
      setConfirmation(undefined)
      setDeleting(false)
    } catch (cause) {
      setConfirmation({ ...target, error: describeFailure(cause) })
    }
  }

  return (
    <Sheet fill
      title={confirmation() ? "Delete profile" : deleting() ? "Delete which profile?" : switching() ? KERNEL_COMMAND_NAMES.profile : "Manage profiles"}
      onClose={() => confirmation() ? cancelDelete() : client.closeSheet()}
      onBack={(deleting() && !confirmation()) || selected() ? back : undefined}
      footer={confirmation() ? <>
        <button class="ghost-text" ref={focusOnMount} aria-disabled={pending() || undefined} onClick={cancelDelete}>Cancel</button>
        <button class="ghost-text" aria-disabled={pending() || successor() === undefined || undefined} aria-busy={pending() || undefined} onClick={() => { void submitDelete() }}>Delete</button>
      </> : undefined}
    >
      <Show when={confirmation()} fallback={
      <ReadingView of={held()} what="the profiles" scope={sessionId()} onRetry={() => { void client.actions.rereadShown() }}>
        {(current) => (
          <Show when={deleting()} fallback={
            <Show when={!locked()} fallback={<SheetRow label={`Profile changes are locked · ${defaults()?.displayName}`} detail="Unset FLYWHEEL_AUTH_PROFILE to create, switch, rename, or delete profiles." />}>
              <Show when={selected()} fallback={
                <Show when={switching()} fallback={
                  <>
                    <SheetRow label="New profile…" detail="Create and select a separate set of credentials" rowRef={restoreRow}
                      onClick={() => { void create().catch(failed("create the profile")) }} />
                    <div class="sheet-section">Rename a profile</div>
                    <Key each={current().chat.availableProfiles} by="id">{owner => (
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
                  <Key each={current().chat.availableProfiles} by="id">{candidate => (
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
                    <SheetRow label={item().label} detail={scopeDetail(item().scope)} disabled={waiting()} working={working(item().scope)}
                      rowRef={element => { if (index() === 0) focusOnMount(element) }}
                      onClick={() => { void apply(item().scope).catch(failed("select the profile")) }} />
                  )}</Key>
                </>}
              </Show>
            </Show>
          }>
            <Key each={current().chat.availableProfiles} by="id">
              {(candidate) => <SheetRow label={candidate().displayName} onClick={() => remove(candidate().id, candidate().displayName)} />}
            </Key>
          </Show>
        )}
      </ReadingView>
      }>
        {(current) => <>
          <SheetRow label={`Delete ${current().displayName}?`} detail={deletionDetail()} />
          <ReadingView of={preview.held()} what="where its sessions go" scope={current().id} onRetry={() => { void preview.refresh() }}>{(effect) =>
            <Show when={effect().kind === "choose"}>
              <label class="sheet-section">Move sessions to
                <select class="sheet-input" required disabled={pending()} value={current().successorId ?? ""} onChange={(event) => {
                  const view = confirmation()
                  if (view && !pending()) setConfirmation({ ...view, successorId: event.currentTarget.value })
                }}>
                  <option value="" disabled>Choose a profile</option>
                  <Key each={candidatesOf(effect())} by="id">{(candidate) => <option value={candidate().id}>{candidate().displayName}</option>}</Key>
                </select>
              </label>
            </Show>
          }</ReadingView>
          <Show when={current().error}>{(error) => <SheetRow label={error()} tone="error" />}</Show>
        </>}
      </Show>
    </Sheet>
  )
}
