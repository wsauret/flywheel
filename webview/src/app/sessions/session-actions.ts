import { describeFailure } from "../../client/format/failure-message.js"
import { sessionNoun, summaryOf } from "../../client/session/view-state.js"
import { useClient } from "../client-context.js"
import { copySessionId } from "./copy/session-copy.js"
import type { SessionListActions } from "./session-list.js"
import { HOST_ACTION_NAMES } from "../../../../src/protocol/client/host/host-action-names.js"
import { effectiveSessionShortTitle, fitSessionTabTitle, sessionTitleProblem, TAB_TITLE_LABEL, type SessionTitlePatch } from "../../../../src/protocol/runtime/app-service-types.js"
import type { ClientContextValue, ConfirmRequest } from "../client-context.js"
import { createComponent, createSignal } from "solid-js"
import { PreviewSheet } from "./preview/session-preview.js"

/** Edit the stored pair and dispatch only the fields the person changed. */
export async function promptSessionRename(client: ClientContextValue, sessionId: string): Promise<void> {
  const row = summaryOf(client.state(), sessionId)
  if (row === undefined) return
  const originalTitle = row.title
  const originalShortTitle = effectiveSessionShortTitle(originalTitle, row.shortTitle)
  const [tabDraft, setTabDraft] = createSignal(originalShortTitle)
  const title = await client.prompt({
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
  })
  if (title === undefined) return
  const shortTitle = tabDraft() === originalShortTitle ? originalShortTitle : fitSessionTabTitle(tabDraft().trim())
  const patch: SessionTitlePatch = {
    ...(title !== originalTitle ? { title: title.trim() } : {}),
    ...(shortTitle !== originalShortTitle ? { shortTitle } : {}),
  }
  if (patch.title !== undefined || patch.shortTitle !== undefined) client.actions.renameSession(sessionId, patch)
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

/** The session list's actions, with the confirmations and prompts they need.
 *  Shared by the rail and the sessions sheet. */
export function useSessionActions(): SessionListActions {
  const client = useClient()
  const writeClipboardText = client.host.capabilities.writeClipboardText
  const titleOf = (sessionId: string) => summaryOf(client.state(), sessionId)?.title ?? sessionId
  const actions: SessionListActions = {
    onPreview: (id) => client.openLocalSheet(() => createComponent(PreviewSheet, { id, actions })),
    onSelect: (sessionId) => {
      // A listed row's title is already the destination's name, so the pane
      // names it from the catalog without a label.
      if (client.stack) client.stack.openChat(sessionId)
      else client.actions.selectSession(sessionId)
      client.closeSheet()
    },
    ...(writeClipboardText === undefined ? {} : {
      onCopy: (sessionId: string) => { void copySessionId(writeClipboardText, client.report, sessionId) },
    }),
    searchChats: (request, signal) => client.actions.searchChats(request, signal),
    onSearchFailed: (cause) => client.report("warning", `Flywheel could not search the messages of your sessions: ${describeFailure(cause)}`),
    onOpenAt: async (sessionId, entryId) => {
      if (client.stack) client.stack.openChat(sessionId)
      client.closeSheet()
      client.markBlock(await client.actions.openAround(sessionId, entryId))
    },
    working: (sessionId) => client.actions.sessionWorking(sessionId),
    onClose: (sessionId) => client.actions.closeSession(sessionId),
    onDelete: async (sessionId) => {
      const confirmed = await client.confirm(sessionDeleteRequest(titleOf(sessionId)))
      if (confirmed) client.actions.removeSession(sessionId)
    },
    onRename: (sessionId) => promptSessionRename(client, sessionId),
    onMarkRead: (sessionId) => client.actions.markRead(sessionId),
    onMarkUnread: (sessionId) => client.actions.markUnread(sessionId),
  }
  return actions
}
