/**
 * Says in a chat when a paid key starts to serve a model that a subscription served there or was passed over for, and
 * when a subscription serves it again (PI-MODEL-114).
 *
 * The state is one fact for each model of a chat, on the chat's session aggregate, for the chat and every agent that
 * it started. A line and its fact land in one commit. This process is the only producer, so it folds the facts of a
 * chat once and then advances its own copy. Everything here runs after the answer and in one lane: a report waits for
 * the reports before it, and no request waits for a report.
 */

import { Schema } from "effect"
import { coalesceRepeats } from "../../../../infra/diagnostics/repeat-coalescer.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import type { AccessProviderCandidate, AccessProviderSelection, PassedRoute, ServedRequest } from "../../../../infra/providers/llm/access/access-provider.js"
import { capacityWaitReasonText } from "../../../../infra/substrate/events/session-notice.js"
import { durableOwnerAggregate, durableOwnerId, type DurableOwner } from "../../../../infra/substrate/facts/durable-owner.js"
import { createEventProjection, parseProjectionFact } from "../../../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../../../infra/substrate/projection/projection-registry.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../../infra/substrate/store/event-store-types.js"
import { workflowRunReader } from "../../../module-contract/module-catalog.js"
import { tryOpenConversationTree } from "../../conversation/tree/conversation-tree-handle.js"
import { owningChat } from "../../metadata/session-metadata-projection.js"
import { ChatModelPayerRecordedFactSchema, type ChatModelPayerRecordedFact, type ModelPayer } from "../../persistence/chat-model-payer-facts.js"
import { prepareSessionFactAppend } from "../../persistence/session-fact-writer.js"
import { publishTranscriptNotice } from "./transcript-notice.js"

/** How long no key may have served a model before the chat says that a subscription serves it again. A provider that
 *  rate limits in bursts moves a model back and forth, and each move would add a line. */
const RETURN_AFTER_MS = 10 * 60_000
const FAILURE_WINDOW_MS = 5 * 60_000

const log = Log.create({ service: "model-payer-notices" })
const parsePayerFact = Schema.decodeUnknownSync(ChatModelPayerRecordedFactSchema, { onExcessProperty: "error" })

type RecordedPayer = ChatModelPayerRecordedFact["payload"]

/** The recorded payer of one model, and when a key last served it. After a restart, the time of the record stands in
 *  for the last paid request. */
interface PayerState {
  readonly payer: ModelPayer
  readonly since: number
  readonly paidAtMs: number
}

export interface ModelPayerNotices {
  /** Takes the report of one served request, charged to `owner`. It returns at once and never throws. */
  observe(owner: DurableOwner, served: ServedRequest): void
  /** Resolves when every report taken so far is settled, and records the failures that are still only counted. Never
   *  rejects. */
  settled(): Promise<void>
}

function recordedPayers(reader: AsyncEventStateReadSurface, chatId: string): Promise<{ readonly models: ReadonlyMap<string, RecordedPayer> }> {
  return heldProjection(reader, `chat-model-payers:${chatId}`, () => createEventProjection<{ readonly models: ReadonlyMap<string, RecordedPayer> }>(reader, {
    name: "chat-model-payers",
    aggregateId: `session:${chatId}`,
    factTypes: ["chat.model_payer.recorded"],
    initialState: () => ({ models: new Map() }),
    reduce(state, event) {
      const { payload } = parseProjectionFact(event, parsePayerFact)
      return { models: new Map(state.models).set(payload.model, payload) }
    },
  })).replay()
}

/** Whether the subscription itself pays, with its included use or with a paid mode that the person allowed. */
function subscriptionPays({ spendMode }: AccessProviderCandidate): boolean {
  return spendMode === "included" || spendMode === "prepaid" || spendMode === "automatic"
}

/** A time on the clock of this machine, with the day when it is not the day of `now`. */
function clockTime(atMs: number, now: number): string {
  const at = new Date(atMs)
  const time = at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
  return at.toDateString() === new Date(now).toDateString() ? time : `${at.toLocaleDateString(undefined, { month: "short", day: "numeric" })} at ${time}`
}

/** The passed subscription routes, one for each provider: the one that serves again first, else the first passed. */
function passedSubscriptions(passed: readonly PassedRoute[], now: number): readonly PassedRoute[] {
  const providers = new Map<string, PassedRoute>()
  for (const route of passed) {
    if (!subscriptionPays(route.candidate)) continue
    const known = providers.get(route.candidate.providerId)
    const sooner = route.untilMs !== undefined && route.untilMs > now && (known?.untilMs === undefined || known.untilMs <= now || route.untilMs < known.untilMs)
    if (known === undefined || sooner) providers.set(route.candidate.providerId, route)
  }
  return [...providers.values()]
}

export function createModelPayerNotices({ reader, writer, providers, now = Date.now }: {
  readonly reader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
  /** The enabled providers, which name the routes. */
  readonly providers: () => Pick<AccessProviderSelection, "definitions">
  readonly now?: () => number
}): ModelPayerNotices {
  /** The chat of each owner that has one. An owner never changes its chat. */
  const chats = new Map<string, string>()
  const payers = new Map<string, Map<string, PayerState>>()
  // One refusing store fails the report of every agent, so the error names the condition.
  const failures = coalesceRepeats<string>({
    windowMs: FAILURE_WINDOW_MS,
    first: (error, owner) => { log.warn("model payer not recorded", { owner, error }) },
    repeated: (error, { count, windowMs }) => { log.warn("model payer not recorded again", { error, count, windowMs }) },
  })

  async function chatOf(owner: DurableOwner): Promise<string | undefined> {
    const key = durableOwnerAggregate(owner)
    const known = chats.get(key)
    if (known !== undefined) return known
    const session = owner.kind === "session" ? owner.sessionId : (await workflowRunReader(reader).read(owner.workflowId))?.launchedFrom.parentSessionId
    const chat = session === undefined ? undefined : await owningChat(reader, session)
    if (chat) chats.set(key, chat.id)
    return chat?.id
  }

  async function payersOf(chatId: string): Promise<Map<string, PayerState>> {
    const known = payers.get(chatId)
    if (known) return known
    const { models } = await recordedPayers(reader, chatId)
    const state = new Map([...models].map(([model, { payer, since }]) => [model, { payer, since, paidAtMs: since }]))
    payers.set(chatId, state)
    return state
  }

  /** Records the payer of a model in the chat, with the line that says so when there is one. False when the chat is
   *  gone or has no conversation yet. */
  async function record(chatId: string, payload: RecordedPayer, message: string | undefined): Promise<boolean> {
    const chat = await owningChat(reader, chatId)
    if (!chat) return false
    const fact = prepareSessionFactAppend(chatId, { type: "chat.model_payer.recorded", version: 1, actor: "flywheel", payload })
    if (message === undefined) {
      await writer.append(fact)
      return true
    }
    const tree = await tryOpenConversationTree({ sessionId: chatId, conversationId: chat.conversationId, store: reader, writer })
    if (!tree) return false
    try {
      await publishTranscriptNotice({ reader, writer }, chatId, tree, { id: `model-payer:${payload.model}:${payload.payer}:${payload.since}`, message }, (appends) => [...appends, fact])
      return true
    } finally { tree.dispose() }
  }

  async function settle(owner: DurableOwner, served: ServedRequest, observedAtMs: number): Promise<void> {
    const { model, attribution: { candidate, routeKind }, passed, chosenAtMs } = served
    const definition = (providerId: string) => providers().definitions.find(({ id }) => id === providerId)
    if (routeKind === "free" || definition(candidate.providerId)?.auth.kind === "none") return
    const payer: ModelPayer = subscriptionPays(candidate) ? "subscription" : "key"
    const passedOver = passedSubscriptions(passed, observedAtMs)
    const chatId = await chatOf(owner)
    if (chatId === undefined) return
    const models = await payersOf(chatId)
    const state = models.get(model)
    if (state?.payer === payer) {
      if (payer === "key") models.set(model, { ...state, paidAtMs: observedAtMs })
      return
    }
    // A slow answer from before the last change says nothing about who pays now.
    if (state !== undefined && chosenAtMs < state.since) return
    if (state === undefined && payer === "key" && passedOver.length === 0) return
    if (state?.payer === "key" && observedAtMs - state.paidAtMs < RETURN_AFTER_MS) return

    const name = (providerId: string): string => definition(providerId)?.displayName ?? providerId
    const keyName = (): string => candidate.kind === "subscription"
      ? `${name(candidate.providerId)}${served.accountLabel === undefined ? "" : ` (${served.accountLabel})`}`
      : `your ${definition(candidate.providerId)?.shortName ?? candidate.providerId} ${candidate.spendMode === "aggregator" ? "key" : "API key"}`
    const reasons = (): string => passedOver.length === 0 ? "No signed-in subscription offers it now."
      : passedOver.map(({ candidate: { providerId }, reason, untilMs }) =>
        `${name(providerId)}: ${capacityWaitReasonText(reason)}${untilMs === undefined || untilMs <= observedAtMs ? "" : ` until ${clockTime(untilMs, observedAtMs)}`}.`).join(" ")
    const message = payer === "key" ? `${model} now runs on ${keyName()} and costs money. ${reasons()}`
      : state === undefined ? undefined
      : `${model} runs on ${name(candidate.providerId)} again.`
    if (!await record(chatId, { model, payer, since: chosenAtMs }, message)) return
    models.set(model, { payer, since: chosenAtMs, paidAtMs: observedAtMs })
    failures.end()
    log.info("model payer changed", { chatId, ownerId: durableOwnerId(owner), model, payer, provider: candidate.providerId, reasons: passedOver.map(({ reason }) => reason) })
  }

  let lane = Promise.resolve()
  return {
    observe(owner, served) {
      const observedAtMs = now()
      lane = lane.then(() => settle(owner, served, observedAtMs)).catch((error: unknown) => { failures.observe(errorMessage(error), durableOwnerAggregate(owner)) })
    },
    settled: () => lane.then(() => { failures.end() }),
  }
}
