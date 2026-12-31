import type { SessionRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import { createChatSubmissions, type ChatSubmissionResult, type ChatSubmissions, type ChatSubmissionsDeps, type LocalChatSubmission, type UnsentChatSubmission } from "../../../../../src/protocol/client/chat/chat-submissions.js"
import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import { lostWithLane } from "../../../../../src/protocol/client/runtime/connection-failures.js"
import { sessionControls } from "../../../../../src/protocol/client/work/session-controls.js"
import { NO_PROVIDER_REFUSAL } from "../../../../../src/protocol/client/providers/provider-summary.js"
import { settledProviderSetup, type ProviderSetup } from "../../../../../src/protocol/client/providers/provider-setup.js"
import type { HoldOutcome } from "../../../../../src/protocol/client/session/held-session-details.js"
import { describeFailure } from "../../format/failure-message.js"

type ChatInput = LocalChatSubmission["input"]

/** The key of the entries sent with no chat open. They are the first messages
 *  of the new chat they create, and move to it once the runtime creates it.
 *  No session id is empty, so the key never names a session. */
export const NEW_CHAT_ENTRIES = ""

/** The page's one outbox: it delivers each message by current admission, not
 *  catalog membership, whichever view sent it. A message is a local entry from
 *  the call until the runtime shows it back, and the workspace retires it as a
 *  transcript adopts the runtime's user message. */
export function createOutbox(options: {
  readonly connection: RuntimeConnection
  readonly row: (id: string) => SessionRow | undefined
  readonly refreshStatus: (id: string) => void
  readonly hold: (id: string) => Promise<HoldOutcome>
  /** Moves the pane to the new chat and answers its id once the runtime
   *  creates it, joining a creation that already runs. */
  readonly newChat: () => Promise<string>
  /** True for the chat the runtime just created for the new chat. It is a
   *  chat by construction, so a message to it waits for no detail. */
  readonly created: (id: string) => boolean
  /** The session's block count this page knows now, which places a message
   *  the runtime accepted in its transcript. */
  readonly position: (id: string) => number | undefined
  /** The session's transcript window, which shows what is queued. */
  readonly transcript: NonNullable<ChatSubmissionsDeps["transcript"]>
  /** Whether a model provider can serve a send, by the one shared rule. */
  readonly providerSetup: (destination: string) => ProviderSetup
  /** Settles once the first auth read answers or fails. */
  readonly providerSetupKnown: (destination: string) => Promise<void>
  /** The messages the page this one replaced sent and the runtime had not
   *  answered. They show queued and go out on the first lane. */
  readonly unsent?: readonly UnsentChatSubmission[]
}): ChatSubmissions {
  const { connection } = options
  /** Per destination, the handoff of its newest message to the connection.
   *  The next message waits for it, so the messages to one session leave in
   *  the order they were sent, even when the first waits for the session's
   *  detail and a later one finds the row at once. */
  const handoffs = new Map<string, Promise<void>>()
  /** Delivers one input to `destination`, which the runtime routes by its
   *  session's kind. A refusal fails the local entry, which keeps the words
   *  on screen for the person to recall. */
  const deliver = async (destination: string, input: ChatInput): Promise<ChatSubmissionResult> => {
    const ahead = handoffs.get(destination)
    let handed = () => {}
    const handoff = new Promise<void>((resolve) => { handed = resolve })
    handoffs.set(destination, handoff)
    try {
      // With no model provider set up, a send would open a chat whose turn
      // fails at once. The setup screen replaces the pane instead, and the
      // words wait in the failed entry until a provider is connected. A known
      // setup is decided in this call, so the pane moves at once.
      const known = options.providerSetup(destination)
      const setup = known === "loading" ? await settledProviderSetup(() => options.providerSetup(destination), () => options.providerSetupKnown(destination)) : known
      if (setup === "none") return { ok: false, error: NO_PROVIDER_REFUSAL }
      // A message with no chat open joins the creation before it waits for
      // the message ahead: once that creation ends no creation runs, and a
      // later join would start a second chat.
      const created = destination === NEW_CHAT_ENTRIES ? options.newChat() : undefined
      created?.catch(() => {})
      if (ahead !== undefined) await ahead
      const route = await routeOf(destination, created)
      if ("error" in route) return { ok: false, error: route.error }
      const sent = connection.dispatch({ type: "session.send", sessionId: route.sessionId, input })
      handed()
      const result = await sent
      if (result.ok) options.refreshStatus(route.sessionId)
      return result
    } finally {
      handed()
      if (handoffs.get(destination) === handoff) handoffs.delete(destination)
    }
  }
  /** The session a message to `destination` goes to, or why it cannot go.
   *  The new chat is a chat by construction, so its messages go to the chat
   *  the runtime creates with no read of its detail. Any other session's row
   *  says whether it takes a message now. */
  const routeOf = async (destination: string, created: Promise<string> | undefined): Promise<{ readonly sessionId: string } | { readonly error: string }> => {
    if (created !== undefined) {
      try {
        return { sessionId: await created }
      } catch (cause) {
        // A creation lost with its connection never ends here: it names its
        // chat and goes out again on the next lane, so the message waits for
        // it like any other. Only the runtime's refusal fails the message,
        // which stays for the person to edit and send.
        return { error: `Flywheel could not start a new session: ${describeFailure(cause)}` }
      }
    }
    if (options.created(destination)) return { sessionId: destination }
    const row = options.row(destination) ?? await heldRow(destination)
    if (typeof row === "string") return { error: row }
    if (!sessionControls(row).message) return { error: "This agent is read-only" }
    return { sessionId: destination }
  }
  /** The row of a destination the pane moved to before its detail arrived,
   *  once the detail answers, or why it cannot be had. The row decides
   *  whether the session takes a message, so the message waits for it. */
  const heldRow = async (sessionId: string): Promise<SessionRow | string> => {
    const outcome = await options.hold(sessionId)
    // A hold released while it read belongs to a pane that moved on. The
    // message still goes where it was sent, so it reads the row once with a
    // plain detail read, which the runtime holds nothing for.
    if (outcome.kind === "released") return readRow(sessionId)
    if (outcome.kind === "missing") return SESSION_MISSING
    if (outcome.kind === "failed") return unreadable(outcome.cause)
    return options.row(sessionId) ?? "Flywheel has not loaded where this message goes yet"
  }
  /** A read lost with its lane is not a reason to refuse the message: the
   *  rejection reaches the submissions owner, and the message waits for the
   *  next lane like a send lost with its lane. */
  const readRow = async (sessionId: string): Promise<SessionRow | string> => {
    try {
      return (await connection.query({ type: "sessionDetail", sessionId })).view?.row ?? SESSION_MISSING
    } catch (cause) {
      if (lostWithLane(cause)) throw cause
      return unreadable(cause)
    }
  }
  /** A waiting message's next send: straight to the runtime, which routes
   *  it by the session's kind, with none of the admission above. */
  const resend = async (sessionId: string, input: ChatInput): Promise<ChatSubmissionResult> => {
    const result = await connection.dispatch({ type: "session.send", sessionId, input })
    if (result.ok) options.refreshStatus(sessionId)
    return result
  }
  return createChatSubmissions({ dispatch: deliver, resend, lanes: connection, position: options.position, transcript: options.transcript, ...(options.unsent === undefined ? {} : { unsent: options.unsent }) })
}

const SESSION_MISSING = "Flywheel could not find where this message goes"
const unreadable = (cause: unknown): string => `Flywheel could not open where this message goes: ${describeFailure(cause)}`
