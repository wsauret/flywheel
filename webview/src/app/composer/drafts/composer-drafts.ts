import type { ComposerCheckpoint } from "../../../client/input/input-reload-checkpoint.js"
import type { ProtocolChatInputObject } from "../../../../../src/protocol/runtime/app-service-types.js"
import { restoreAttachments } from "../attachments/attachments.js"

type Draft = ComposerCheckpoint["active"]

/** Puts a message back into a draft, after what the draft holds. */
function returnMessage(draft: Draft | undefined, message: Draft): Draft {
  const restored = restoreAttachments(draft?.attachments ?? [], message)
  return { text: [draft?.text, restored.text].filter(Boolean).join("\n"), attachments: restored.attachments }
}

/** The checkpoint with `messages`, in order, back in the new chat's draft, ahead of what it holds. */
export function returnToNewChat(checkpoint: ComposerCheckpoint | undefined, messages: readonly ProtocolChatInputObject[]): ComposerCheckpoint | undefined {
  if (messages.length === 0) return checkpoint
  const saved: ComposerCheckpoint = checkpoint ?? { active: { text: "", attachments: [] }, drafts: {}, questions: {} }
  const key = saved.sessionId === undefined ? "active" : "newChat"
  const inputs = [...messages.map(({ text, attachments = [] }) => ({ text, attachments })), saved[key] ?? { text: "", attachments: [] }]
  return { ...saved, [key]: inputs.reduce<Draft>(returnMessage, { text: "", attachments: [] }) }
}

/** The composer holds active input. Inactive drafts outlive transcript eviction. */
export function createComposerDrafts(inactive: Map<string, Draft>, initialSessionId: string | undefined, orphaned: (sessionId: string) => boolean = () => false) {
  let sessionId = initialSessionId
  let newChat: Draft | undefined
  const read = (id: string) => inactive.get(id)
  const keep = (id: string | undefined, input: Draft | undefined) => {
    if (id === undefined) newChat = input
    else if (input?.text || input?.attachments.length) inactive.set(id, input)
    else inactive.delete(id)
  }
  /** A draft whose session is gone waits for the next new session, which takes one at a time. */
  function take(id: string | undefined): Draft | undefined {
    const orphan = id === undefined && !newChat?.text && !newChat?.attachments.length ? [...inactive.keys()].find(orphaned) : undefined
    if (orphan !== undefined) return take(orphan)
    const input = id === undefined ? newChat : read(id)
    keep(id, undefined)
    return input
  }
  return {
    /** Only the original pane receives the withdrawn message, even if the
     *  request finishes while another pane is active. */
    recall(source: string | undefined, input: Draft, active: Draft): Draft | undefined {
      const previous = source === sessionId ? active : source === undefined ? newChat : read(source)
      const merged = returnMessage(previous, input)
      if (source === sessionId) return merged
      keep(source, merged)
      return undefined
    },
    /** A late command refusal belongs to its original pane, not the one
     *  now selected. Do not turn it into part of another draft or message. */
    restoreCommand(source: string | undefined, text: string, active: Draft): Draft | undefined {
      const existing = source === sessionId ? active : source === undefined ? newChat : read(source)
      if (existing?.text || existing?.attachments.length) return undefined
      const restored = { text, attachments: [] }
      if (source === sessionId) return restored
      keep(source, restored)
      return undefined
    },
    /** Removes accepted words from their source draft, including an inactive owner. */
    settle(source: string | undefined, acceptedText: string, active: Draft, match: "prefix" | "exact" = "prefix"): Draft {
      const input = source === sessionId ? active : source === undefined ? newChat : read(source)
      if (!input || (match === "exact" ? input.text !== acceptedText : !input.text.startsWith(acceptedText))) return active
      const remaining = { ...input, text: input.text.slice(acceptedText.length) }
      if (source === sessionId) return remaining
      keep(source, remaining.text || remaining.attachments.length ? remaining : undefined)
      return active
    },
    /** Transfers only the source's unsent remainder, without selecting either session. */
    finish(source: string, parent: string, active: Draft) {
      const input = source === sessionId ? active : read(source)
      if (source === parent || !input || (!input.text && !input.attachments.length)) return { active, moved: false }
      const previous = parent === sessionId ? active : read(parent)
      const merged = { text: previous?.text ? `${previous.text}\n\n${input.text}` : input.text, attachments: [...previous?.attachments ?? [], ...input.attachments] }
      if (source !== sessionId) keep(source, undefined)
      if (parent !== sessionId) keep(parent, merged)
      return { active: parent === sessionId ? merged : source === sessionId ? { text: "", attachments: [] } : active, moved: true }
    },
    /** Appends to an inactive session without changing the selected draft. */
    append(id: string, input: Draft): void {
      const previous = read(id)
      keep(id, { text: previous?.text ? `${previous.text}\n\n${input.text}` : input.text, attachments: [...previous?.attachments ?? [], ...input.attachments] })
    },
    move(next: string | undefined, active: Draft, created: boolean): Draft | undefined {
      const previous = sessionId
      sessionId = next
      if (previous === undefined && created) {
        newChat = undefined
        return active.text || active.attachments.length ? active : take(undefined) ?? active
      }
      keep(previous, active)
      return take(next)
    },
    capture(): Pick<ComposerCheckpoint, "sessionId" | "newChat" | "drafts"> {
      return {
        sessionId, newChat,
        drafts: Object.fromEntries(inactive),
      }
    },
    adopt(saved: ComposerCheckpoint): Draft | undefined {
      newChat = saved.newChat
      for (const [id, input] of Object.entries(saved.drafts)) keep(id, input)
      if (saved.sessionId === sessionId) return saved.active
      keep(saved.sessionId, saved.active)
      return take(sessionId)
    },
  }
}
