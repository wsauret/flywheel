import { mock } from "bun:test"
import { createRoot, createSignal } from "solid-js"

import type { FeedProjectChats } from "../../../../../../../src/protocol/client/session/account-feed-reader.js"
import type { ProjectOffers } from "../../../../../../../src/protocol/client/projects/add-project.js"
import type { ForgetProjectOutcome } from "../../../../../../../src/protocol/runtime/account-attach.js"
import { createModalStack } from "../../../../../../../src/tui/components/modal-stack.js"
import { useSessionModal } from "../../../../../../../src/tui/hooks/overlays/modals/session/use-session-modal.js"
import type { PlacedTarget } from "../../../../../../../src/tui/terminal/terminal-places.js"
import { createKeymap } from "../../../../../../../src/tui/terminal/keymap/keymap.js"
import { commandRowText } from "../../../../../../../src/tui/modals/session-picker/picker-helpers.js"
import { fakeLanes } from "../../../../../../helpers/fake-lanes.js"
import { recordedDispatch, runtimeDispatch, runtimeQuery, type QueryAnswer } from "../../../../../../helpers/runtime-dispatch.js"
import { session } from "../../../_session-modal-fixtures.js"

export type ProjectList = ReturnType<typeof createList>

/** The Sessions list over the projects of the account feed. `connected` names the ones with a tab. */
export async function withList(options: {
  readonly userDataRoot?: string
  readonly projects: readonly FeedProjectChats[]
  readonly connected?: readonly string[]
  readonly front?: { readonly project: string; readonly sessionId?: string }
  readonly tabs?: readonly PlacedTarget[]
  readonly answer?: () => Promise<{ ok: true } | { ok: false; error: string }>
  readonly search?: { readonly [id: string]: QueryAnswer<"chatSearch"> }
  readonly forget?: (id: string) => Promise<ForgetProjectOutcome>
  readonly offers?: ProjectOffers
}, run: (t: ProjectList) => Promise<void> | void): Promise<void> {
  await createRoot(async (dispose) => {
    try { await run(createList(options)) } finally { dispose() }
  })
}

function createList(options: Parameters<typeof withList>[0]) {
  const [projects, setProjects] = createSignal(options.projects)
  const modals = createModalStack()
  const calls: string[] = []
  const toasts: string[] = []
  const clients: string[] = []
  const renames: string[] = []
  const keep = mock(() => {})
  const release = mock(() => {})
  // The terminal closes the list once the chat is in front.
  const openChat = mock(async (project: string, id: string, _title: string, landOn?: string) => { modals.clear(); calls.push(`open ${project} ${id}${landOn ? ` at ${landOn}` : ""}`) })
  const newChat = mock(async (project: string) => { modals.clear(); calls.push(`new ${project}`) })
  const signals = (id: string) => ({
    listedSessions: () => projects().find((project) => project.id === id)?.listed.map((chat) => session({ id: chat.id, title: chat.title })) ?? [],
    hiddenSessions: () => new Set<string>(), sessionCatalogErrors: () => [], statusView: () => undefined,
  })
  const connected = new Map((options.connected ?? []).map((id) => [id, signals(id)]))
  const front = () => ({ project: options.front?.project ?? "a", sessionId: options.front?.sessionId })
  const hook = useSessionModal({
    openDecisionInbox: () => {},
    userDataRoot: options.userDataRoot ?? "/scratch/account", offers: options.offers,
    modal: modals, keys: { resolve: createKeymap().keymap.resolve, closingArrow: () => "left", lastChat: () => {}, nextNeedsYou: () => {} }, now: () => 1_000_000,
    chats: { projects, forget: options.forget }, connected: () => connected,
    connections: {
      keep, release, look: () => undefined,
      client: (id) => {
        clients.push(id)
        const answer = async () => await options.answer?.() ?? { ok: true as const }
        return {
          ...fakeLanes().client, subscribe: () => () => {}, close: async () => {},
          query: runtimeQuery({ chatSearch: options.search?.[id] ?? (async () => ({ chats: [] })) }),
          dispatch: recordedDispatch(
            (mutation) => {
              calls.push(`${mutation.type} ${id} ${"sessionId" in mutation ? mutation.sessionId : ""}`)
              if (mutation.type === "session.rename") renames.push(mutation.title ?? "")
            },
            runtimeDispatch({ "session.delete": answer, "session.rename": answer, "session.close": answer, "chat.mark_read": answer, "chat.mark_unread": answer, "chat.interrupt": answer, "chat.resume": answer }),
          ),
        }
      },
    },
    joinWaiting: ({ id }) => { calls.push(`waiting ${id}`) },
    front, tabs: () => options.tabs ?? [], openChat, newChat, openById: async (id) => { calls.push(`id ${id}`) },
    closeChat: async (project, id) => { calls.push(`tab close ${project} ${id}`) },
    removeTab: (project, id) => { calls.push(`tab gone ${project} ${id}`) },
    toastAbout: ({ id, label }) => ({ message, variant }) => { toasts.push(`${variant}: ${id === front().project ? "" : `${label}: `}${message}`) },
    showToast: ({ message, variant }) => { toasts.push(`${variant}: ${message}`) },
    clipboard: { copy: async (text) => { calls.push(`copy ${text}`); return "clipboard" }, readImage: async () => null },
  }, 0)
  const rows = () => hook.sessionModalResult().rows
  const labelOf = (row: ReturnType<typeof rows>[number] | undefined): string => {
    switch (row?.kind) {
      case undefined: return "none"
      case "header": return row.label
      case "note": return row.text
      case "reading": return `reading ${row.what}`
      case "corrupt": return row.sessionId
      case "session":
      case "found": return `${row.project.id}/${row.chat.id}`
      case "new": return row.project.label
      case "offer":
      case "add":
      case "retry":
      case "more":
      case "waiting":
      case "search": return commandRowText(row)
    }
  }
  return {
    hook, modals, calls, toasts, clients, renames, keep, release, setProjects,
    labels: () => rows().map(labelOf),
    status: () => hook.sessionModalResult().status?.text,
    selected: () => labelOf(rows()[hook.modalCursor()]),
    /** Selects the row with this label. */
    select(label: string) {
      const index = rows().findIndex((row) => labelOf(row) === label)
      if (index < 0) throw new Error(`no row ${label} in ${rows().map(labelOf).join(", ")}`)
      hook.selectModalItem(index)
    },
    enter: () => { modals.input({ name: "return" }) },
    type: (text: string) => { for (const letter of text) modals.input({ name: letter, raw: letter, sequence: letter }) },
    keys: () => hook.sessionModalActions().map(({ key, label }) => `${key} ${label}`),
    done: () => calls.splice(0),
  }
}
