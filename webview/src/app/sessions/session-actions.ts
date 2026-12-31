import type { AccountTarget } from "../../host.js"
import { sessionNoun, summaryOf } from "../../client/session/view-state.js"
import { useClient } from "../client-context.js"
import { copySessionId } from "./copy/session-copy.js"
import type { SessionListActions } from "./rows/session-rows.js"
import { HOST_ACTION_NAMES } from "../../../../src/protocol/client/host/host-action-names.js"
import { refusalStands, effectiveSessionShortTitle, fitSessionTabTitle, sessionTitleProblem, TAB_TITLE_LABEL, type SessionTitlePatch } from "../../../../src/protocol/runtime/app-service-types.js"
import type { ClientContextValue, ConfirmRequest } from "../client-context.js"
import { createComponent, createSignal } from "solid-js"
import { dispatchInterrupt, resumeNotice } from "../../../../src/protocol/client/work/session-controls.js"
import { controlActionKey } from "../../client/action-key.js"
import { PreviewSheet } from "./preview/session-preview.js"

/** Edit the stored pair and dispatch only the fields the person changed. */
export async function promptSessionRename(client: ClientContextValue, sessionId: string): Promise<void> {
  const row = summaryOf(client.state(), sessionId)
  if (row === undefined) return
  const originalTitle = row.title
  const originalShortTitle = effectiveSessionShortTitle(originalTitle, row.shortTitle)
  const [tabDraft, setTabDraft] = createSignal(originalShortTitle)
  await client.prompt({
    title: HOST_ACTION_NAMES["flywheel.renameSession"],
    label: "Title",
    initialValue: originalTitle,
    secondaryField: {
      label: TAB_TITLE_LABEL,
      initialValue: originalShortTitle,
      onChange: setTabDraft,
      validate: () => tabDraft().trim().length === 0 ? "A tab title cannot be empty." : undefined,
    },
    confirmLabel: "Rename",
    validate: sessionTitleProblem,
    async submit(title) {
      const shortTitle = tabDraft() === originalShortTitle ? originalShortTitle : fitSessionTabTitle(tabDraft().trim())
      const patch: SessionTitlePatch = {
        ...(title !== originalTitle ? { title: title.trim() } : {}),
        ...(shortTitle !== originalShortTitle ? { shortTitle } : {}),
      }
      if (patch.title !== undefined || patch.shortTitle !== undefined) await client.actions.renameSession(sessionId, patch)
    },
  })
}

/** The question every web control that deletes the session or agent `title`
 *  names asks first. The runtime also deletes the work that the session owns
 *  (PI-INTERACTION-088), and there is nothing to undo afterwards. */
export function sessionDeleteRequest(title: string, noun: ReturnType<typeof sessionNoun> = "session"): ConfirmRequest {
  return {
    title: `Delete "${title}"?`,
    detail: "This also deletes its subagents and workflows, and cannot be undone. Files that it changed in your project stay as they are.",
    confirmLabel: `Delete ${noun}`,
    destructive: true,
  }
}

/** Run an admitted control in the attached project. Resume selects the chat
 *  first. The client's action owner reports refusals and joins duplicate runs. */
export function runSessionControl(client: ClientContextValue, id: string, action: "interrupt" | "resume", select: (id: string) => void) {
  return client.actions.run(controlActionKey(action, id), async () => {
    if (action === "interrupt") {
      const refusal = await dispatchInterrupt(client.connection, { id, kind: "chat" })
      if (refusal) throw new Error(refusal.reason)
    } else {
      select(id)
      const result = await client.connection.dispatch({ type: "chat.resume", sessionId: id })
      if (!result.ok) throw new Error(result.error)
      const message = resumeNotice(result)
      if (message) client.report("info", message)
    }
  })
}

/** The session list's actions, with the confirmations and prompts they need.
 *  Shared by the rail and the sessions sheet, which passes `showPreview` to
 *  keep itself open under the preview. */
export function useSessionActions(showPreview?: SessionListActions["onPreview"]): SessionListActions {
  const client = useClient()
  const writeClipboardText = client.host.capabilities.writeClipboardText
  const titleOf = (sessionId: string) => summaryOf(client.state(), sessionId)?.title ?? sessionId
  const actions: SessionListActions = {
    onPreview: (id, projectId) => {
      client.account?.stay()
      if (showPreview) showPreview(id, projectId)
      else client.openLocalSheet(() => createComponent(PreviewSheet, {
        id, projectId, actions: client.account ? projectActions(client, actions, projectId) : actions,
      }))
    },
    onRun: (id, action) => { void runSessionControl(client, id, action, actions.onSelect) },
    onSelect: (sessionId) => {
      const account = client.account
      const feed = account?.projects().find(project => project.id === account.host.projectId)
      const since = feed?.needing.get(sessionId)?.question?.openedAt ?? client.state().waitingById?.get(sessionId)?.openedAt
      client.readingPlaces.selectQuestion(sessionId, since)
      // A listed row's title is already the destination's name, so the pane
      // names it from the catalog without a label.
      if (client.stack) client.stack.openChat(sessionId)
      else client.actions.selectSession(sessionId)
      client.closeSheet()
    },
    ...(writeClipboardText === undefined ? {} : {
      onCopy: (sessionId: string) => { void copySessionId(writeClipboardText, client.report, sessionId) },
    }),
    messages: client.connection,
    onOpenAt: async (sessionId, entryId) => {
      if (client.stack) client.stack.openChat(sessionId)
      client.closeSheet()
      client.markBlock(await client.actions.openAround(sessionId, entryId))
    },
    working: (sessionId) => client.actions.sessionWorking(sessionId),
    onClose: (sessionId) => client.actions.closeSession(sessionId),
    onDelete: async (sessionId) => {
      client.account?.stay()
      const confirmed = await client.confirm(sessionDeleteRequest(titleOf(sessionId)))
      if (confirmed) client.actions.removeSession(sessionId)
    },
    onRename: (sessionId) => {
      client.account?.stay()
      return promptSessionRename(client, sessionId)
    },
    onMarkRead: (sessionId) => client.actions.markRead(sessionId),
    onMarkUnread: (sessionId) => client.actions.markUnread(sessionId),
  }
  return client.account ? projectActions(client, actions) : actions
}

/** Account rows use project-qualified operations. Only the attached project's
 *  rows may reach the current client's detail readers and mutation controls. */
export function projectActions(client: ClientContextValue, actions: SessionListActions, requested?: string): SessionListActions {
  const account = client.account!
  const projectId = requested ?? account.host.projectId
  const pin = {
    pinned: (id: string) => account.pinned(projectId, id),
    onPin: (id: string) => account.togglePin(projectId, id),
  }
  if (requested === undefined || (projectId === account.host.projectId && client.state().stage !== "starting" && !refusalStands(client.state().health))) return { ...actions, ...pin }
  const switchTo = (action?: Extract<AccountTarget, { kind: "session" }>["action"]) => (sessionId: string) => {
    void openProject(client, projectId, { kind: "session", sessionId, ...(action === undefined ? {} : { action }) })
  }
  return {
    ...pin,
    working: id => account.opening() === projectId && account.openingSession() === id,
    onRun: (id, action) => switchTo(action)(id),
    onPreview: id => actions.onPreview?.(id, projectId),
    onSelect: switchTo(),
    onLivePreview: switchTo("preview"),
    onClose: switchTo("close"),
    onRename: switchTo("rename"),
    onMarkRead: switchTo("markRead"),
    onMarkUnread: switchTo("markUnread"),
    onDelete: switchTo("delete"),
    ...(actions.onCopy === undefined ? {} : { onCopy: actions.onCopy }),
  }
}

/** The newest choice of the person decides (PI-INTERACTION-049), so a later one
 *  takes the place of an open that waits, up to the save of this page's input.
 *  An Add project picker supplies its cancellation signal and displays any
 *  refusal in the selected row. Resolves with whether the page leaves, because
 *  a switch can end without a failure. */
export async function openProject(client: ClientContextValue, projectId: string, target: AccountTarget, cancelled?: AbortSignal): Promise<boolean> {
  const account = client.account!
  const choice = account.choose(projectId, target)
  if (choice === "joined") return false
  if (choice === "leaving") {
    const label = account.projects().find(project => project.id === account.opening())?.label ?? "the other project"
    client.report("info", `Flywheel already opens ${label}. Choose again once it is open.`)
    return false
  }
  const signal = cancelled ? AbortSignal.any([cancelled, choice.signal]) : choice.signal
  let left = false
  try {
    if (choice.after) await choice.after
    if (signal.aborted) return false
    await account.host.open(projectId, target, async leave => {
      if (signal.aborted) return
      choice.saves()
      const commit = () => { leave(); left = true }
      if (client.leaveProject) await client.leaveProject(commit, signal)
      else commit()
    })
  } catch (cause) {
    if (signal.aborted) return false
    if (cancelled) throw cause
    if (!client.signal.aborted) client.report("warning", "Could not open this project. Try again.")
  } finally {
    choice.end()
  }
  return left
}
