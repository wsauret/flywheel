import { afterEach, describe, expect, spyOn, test } from "bun:test"
import type { DurableOwner } from "../../../../../../src/infra/substrate/facts/durable-owner"
import { Log } from "../../../../../../src/infra/diagnostics/log"
import type { AccessProviderCandidate, PassedRoute, ServedRequest } from "../../../../../../src/infra/providers/llm/access/access-provider"
import { asAsyncEventReadSurface, asAsyncEventWriter, type AsyncEventWriter, type LocalSqliteEventStore } from "../../../../../../src/infra/substrate/store/event-store-types"
import { createConversationTreeWriterController } from "../../../../../../src/orchestration/chat/tree-writer"
import { registerLiveSessionControl } from "../../../../../../src/orchestration/session/control/live-session-control"
import { createModelPayerNotices } from "../../../../../../src/orchestration/session/control/messaging/model-payer-notices"
import { tryOpenConversationTree } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle"
import { createSessionManager } from "../../../../../../src/orchestration/session/manager"
import { projectFolders } from "../../../../../helpers/directories"
import { testProviderSelection } from "../../../../../helpers/provider-authority"
import { countStateRequests } from "../../../../../helpers/state-requests"
import { workflowParentBinding } from "../../../../../helpers/workflow-parent"
import { cleanupTmpRoot, finalizeTestSessionDeletion, makeDepsWithStore, makeTmpDir, publishTestSubagent, publishTestWorkflow, startTestWorkflowMember } from "../../_session-manager-fixtures"

const MODEL = "claude-opus-5.6"
const MINUTE = 60_000
const TWO_PM = new Date(2026, 11, 25, 14, 0).getTime()
const THREE_PM = TWO_PM + 60 * MINUTE
const clockText = new Date(THREE_PM).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })

const agent = (sessionId: string): DurableOwner => ({ kind: "session", sessionId })

const claude = (spendMode: "included" | "automatic" | "direct_api" = "included", instanceId = "account-1"): AccessProviderCandidate => ({ kind: "subscription", providerId: "claude_agent_sdk", instanceId, spendMode })
const key = (providerId = "anthropic_api"): AccessProviderCandidate => ({ kind: "singleton", providerId, spendMode: providerId === "openrouter" ? "aggregator" : "direct_api" })
const spent: PassedRoute = { candidate: claude(), reason: "spent", untilMs: THREE_PM }

const SPENT_LINE = `${MODEL} now runs on your Anthropic API key and costs money. Anthropic Subscription: its usage limit is spent until ${clockText}.`
const RETURN_LINE = `${MODEL} runs on Anthropic Subscription again.`

afterEach(() => { cleanupTmpRoot() })

async function project(options: { readonly writer?: (store: LocalSqliteEventStore) => AsyncEventWriter } = {}) {
  const root = makeTmpDir()
  const { deps, store } = makeDepsWithStore(root)
  const manager = createSessionManager(deps)
  const counter = countStateRequests(asAsyncEventReadSurface(store))
  const { reader } = counter
  const writer = options.writer?.(store) ?? asAsyncEventWriter(store)
  const clock = { ms: TWO_PM }
  const service = () => createModelPayerNotices({ reader, writer, providers: testProviderSelection, now: () => clock.ms })
  const chat = await manager.createChat({ id: "chat", conversationId: "chat-conversation", name: "Chat" })
  const treeOf = async (sessionId: string) => {
    const session = await manager.read(sessionId)
    const tree = await tryOpenConversationTree({ sessionId, conversationId: session!.conversationId, store: reader, writer })
    return tree!
  }
  return {
    root, store, manager, reader, writer, clock, service, chat, requests: counter.take,
    /** Reports a request that chose `candidate` at the clock's time and was answered at once. */
    served: (candidate: AccessProviderCandidate, fields: Partial<Omit<ServedRequest, "attribution">> & { readonly routeKind?: "free" } = {}): ServedRequest => {
      const { routeKind, ...rest } = fields
      return { model: MODEL, attribution: { candidate, wireModelId: MODEL, dataUse: "standard", ...(routeKind ? { routeKind } : {}) }, passed: [], chosenAtMs: clock.ms, ...rest }
    },
    /** The lines that a chat's transcript holds beside its messages. */
    lines: async (sessionId: string) => (await (await treeOf(sessionId)).getBranch()).flatMap((entry) => entry.kind === "message" && entry.displayOnly === true && entry.message.kind === "system" ? [entry.message.content] : []),
    payers: (sessionId: string) => store.read({ aggregateId: `session:${sessionId}`, types: ["chat.model_payer.recorded"] }).map(({ payload }) => payload),
  }
}

describe("a paid key takes over a model from a subscription (PI-MODEL-114)", () => {
  test("one line in the chat for 30 agents that move at once, shown live, and none in another chat", async () => {
    const p = await project()
    const other = await p.manager.createChat({ id: "other", conversationId: "other-conversation", name: "Other" })
    const child = await publishTestSubagent(p.manager, p.root, "child", p.chat)
    const grandchild = await publishTestSubagent(p.manager, p.root, "grandchild", child)
    const workflow = await publishTestWorkflow(p.manager, { launchedFrom: await workflowParentBinding(p.manager, { workflowDefinitionId: "fixture-workflow", parentSessionId: p.chat }) })
    const member = await startTestWorkflowMember(p.manager, p.store, workflow)
    const shown: string[] = []
    const unused = async (): Promise<never> => { throw new Error("unused") }
    const release = registerLiveSessionControl(p.reader, { sessionId: p.chat, state: unused, deliver: unused, notify: unused, publishCommittedNotice: ({ message }) => { shown.push(message) } })
    const notices = p.service()
    for (const session of [p.chat, child, grandchild, member, other]) notices.observe(agent(session), p.served(claude()))
    p.clock.ms += MINUTE
    const agents = [p.chat, child, grandchild, member]
    for (let index = 0; index < 30; index++) notices.observe(agent(agents[index % agents.length]!), p.served(key(), { passed: [spent], chosenAtMs: p.clock.ms + index }))
    // The title of a workflow charges the run, which is no session.
    notices.observe({ kind: "workflow", workflowId: workflow }, p.served(key(), { model: "title-model", passed: [spent] }))
    await notices.settled()
    release()

    const lines = [SPENT_LINE, SPENT_LINE.replace(MODEL, "title-model")]
    expect(await p.lines(p.chat)).toEqual(lines)
    expect(shown).toEqual(lines)
    expect(p.payers(p.chat)).toEqual([
      { model: MODEL, payer: "subscription", since: TWO_PM }, { model: MODEL, payer: "key", since: TWO_PM + MINUTE },
      { model: "title-model", payer: "key", since: TWO_PM + MINUTE },
    ])
    expect(await p.lines(other)).toEqual([])
    expect(p.payers(other)).toEqual([{ model: MODEL, payer: "subscription", since: TWO_PM }])
    expect(p.payers(child)).toEqual([])
  })

  test("the line never enters the model's history, also when it lands inside an open tool exchange", async () => {
    const p = await project()
    const turn = createConversationTreeWriterController({ sessionId: p.chat, conversationId: "chat-conversation", ...projectFolders(p.root), store: p.reader, projectionReader: p.reader, writer: p.writer })
    await turn.commitUserTurn("look")
    turn.beginTurn()
    await turn.recordCanonicalMessage({ kind: "assistant", content: [{ type: "tool_use", id: "call-1", name: "search", input: {} }] })
    const notices = p.service()
    notices.observe(agent(p.chat), p.served(key(), { passed: [spent] }))
    await notices.settled()
    await turn.recordCanonicalMessage({ kind: "toolResult", toolUseId: "call-1", content: [{ type: "text", text: "found" }] })
    await turn.recordCanonicalMessage({ kind: "assistant", content: "done" })
    await turn.endTurn()

    expect(await p.lines(p.chat)).toEqual([SPENT_LINE])
    const { messages } = await turn.buildContext({ allowAssistantTail: true })
    expect(messages.map(({ kind }) => kind)).toEqual(["user", "assistant", "toolResult", "assistant"])
    expect(JSON.stringify(messages)).not.toContain("costs money")
    await turn.dispose()
  })

  test.each([
    ["a spent limit without a stated reset", key(), [{ candidate: claude(), reason: "spent" }], "your Anthropic API key", "Anthropic Subscription: its usage limit is spent."],
    ["a spent limit that resets on another day", key("openrouter"), [{ ...spent, untilMs: THREE_PM + 24 * 60 * MINUTE }], "your OpenRouter key", `Anthropic Subscription: its usage limit is spent until Dec 26 at ${clockText}.`],
    ["a time that passed while the answer ran", key(), [{ candidate: claude(), reason: "spent", untilMs: TWO_PM }], "your Anthropic API key", "Anthropic Subscription: its usage limit is spent."],
    [
      "several accounts and providers, each named once with the account that serves again first", key(),
      [{ candidate: claude(), reason: "spent", untilMs: THREE_PM + MINUTE }, { candidate: claude("automatic"), reason: "unavailable" }, { candidate: claude("included", "account-2"), reason: "spent", untilMs: THREE_PM }, { candidate: { kind: "subscription", providerId: "chatgpt", instanceId: "account-3", spendMode: "included" }, reason: "spent" }, { candidate: key("openai_api"), reason: "spent" }],
      "your Anthropic API key", `Anthropic Subscription: its usage limit is spent until ${clockText}. ChatGPT Subscription: its usage limit is spent.`,
    ],
    ["an account of a subscription provider that is billed for each request", claude("direct_api", "account-9"), [{ candidate: claude(), reason: "spent" }], "Anthropic Subscription (work@example.com)", "Anthropic Subscription: its usage limit is spent."],
  ] satisfies [string, AccessProviderCandidate, PassedRoute[], string, string][])("in a new chat, says why for %s", async (_name, candidate, passed, payer, reason) => {
    const p = await project()
    const notices = p.service()
    notices.observe(agent(p.chat), p.served(candidate, { passed, accountLabel: "work@example.com" }))
    await notices.settled()
    expect(await p.lines(p.chat)).toEqual([`${MODEL} now runs on ${payer} and costs money. ${reason}`])
  })

  test.each([
    ["no passed route", []],
    ["a rate limit", [{ candidate: claude(), reason: "rate_limited", untilMs: THREE_PM }]],
    ["an outage", [{ candidate: claude(), reason: "unavailable" }]],
    ["a refused model", [{ candidate: claude(), reason: "not_offered" }]],
    ["only paid usage spent", [{ candidate: claude("automatic"), reason: "spent" }]],
    ["one spent account and another unavailable at the same provider", [spent, { candidate: claude("included", "account-2"), reason: "unavailable" }]],
  ] satisfies [string, PassedRoute[]][])("no switch or return line for %s", async (_name, passed) => {
    const p = await project()
    const notices = p.service()
    notices.observe(agent(p.chat), p.served(claude("automatic")))
    p.clock.ms += MINUTE
    notices.observe(agent(p.chat), p.served(key(), { passed }))
    p.clock.ms += 10 * MINUTE
    notices.observe(agent(p.chat), p.served(claude()))
    await notices.settled()
    expect(await p.lines(p.chat)).toEqual([])
    expect(p.payers(p.chat)).toEqual([{ model: MODEL, payer: "subscription", since: TWO_PM }])
  })

  test("a silent paid request does not suppress a later spent limit", async () => {
    const p = await project()
    const notices = p.service()
    notices.observe(agent(p.chat), p.served(key(), { passed: [{ candidate: claude(), reason: "unavailable" }] }))
    p.clock.ms += MINUTE
    notices.observe(agent(p.chat), p.served(key(), { passed: [spent] }))
    await notices.settled()
    expect(await p.lines(p.chat)).toEqual([SPENT_LINE])
    expect(p.payers(p.chat)).toEqual([{ model: MODEL, payer: "key", since: TWO_PM + MINUTE }])
  })

  test("a model that no subscription offers, a free route, and a server without a key cause no line and no record", async () => {
    const p = await project()
    const [local, ...definitions] = testProviderSelection().definitions
    const keyless = { ...local!, id: "local_server", auth: { kind: "none", lineage: "endpoint", statusRank: 50 } as const }
    const notices = createModelPayerNotices({ reader: p.reader, writer: p.writer, providers: () => ({ definitions: [keyless, ...definitions] }), now: () => p.clock.ms })
    notices.observe(agent(p.chat), p.served(key()))
    notices.observe(agent(p.chat), p.served(key("openrouter"), { routeKind: "free", passed: [spent] }))
    notices.observe(agent(p.chat), p.served(key("local_server"), { passed: [spent] }))
    await notices.settled()
    expect(await p.lines(p.chat)).toEqual([])
    expect(p.payers(p.chat)).toEqual([])
  })

  test("a request that changes nothing reads and writes nothing, whatever the number of agents", async () => {
    const p = await project()
    const child = await publishTestSubagent(p.manager, p.root, "child", p.chat)
    const notices = p.service()
    for (const session of [p.chat, child]) notices.observe(agent(session), p.served(claude()))
    await notices.settled()
    const position = p.store.currentPosition()
    p.requests()
    for (let index = 0; index < 50; index++) notices.observe(agent(index % 2 ? p.chat : child), p.served(claude()))
    await notices.settled()
    expect(p.requests()).toEqual([])
    expect(p.store.currentPosition()).toBe(position)
  })
})

describe("the subscription serves the model again", () => {
  test("says so once, only after ten minutes without a paid request", async () => {
    const p = await project()
    const notices = p.service()
    const at = async (minutes: number, candidate: AccessProviderCandidate, passed: PassedRoute[] = []) => {
      p.clock.ms = TWO_PM + minutes * MINUTE
      notices.observe(agent(p.chat), p.served(candidate, { passed }))
      await notices.settled()
      return (await p.lines(p.chat)).length
    }
    expect(await at(0, key(), [spent])).toBe(1)
    expect(await at(8, key(), [{ candidate: claude(), reason: "rate_limited" }])).toBe(1)
    expect(await at(17.9, claude())).toBe(1)
    expect(await at(18, claude())).toBe(2)
    expect(await at(40, claude())).toBe(2)
    expect(await p.lines(p.chat)).toEqual([SPENT_LINE, RETURN_LINE])
    expect(await at(41, key(), [spent])).toBe(3)
  })

  test("a slow answer from before a change turns nothing back", async () => {
    const p = await project()
    const notices = p.service()
    const slowPaid = p.served(key(), { passed: [spent] })
    p.clock.ms += MINUTE
    notices.observe(agent(p.chat), p.served(claude()))
    notices.observe(agent(p.chat), slowPaid)
    await notices.settled()
    expect(await p.lines(p.chat)).toEqual([])

    const slowIncluded = p.served(claude())
    p.clock.ms += MINUTE
    notices.observe(agent(p.chat), p.served(key(), { passed: [spent] }))
    p.clock.ms += 30 * MINUTE
    notices.observe(agent(p.chat), slowIncluded)
    await notices.settled()
    expect(await p.lines(p.chat)).toEqual([SPENT_LINE])
  })

  test("a restart repeats no line, and counts the ten minutes from the recorded change", async () => {
    const p = await project()
    const first = p.service()
    first.observe(agent(p.chat), p.served(key(), { passed: [spent] }))
    await first.settled()

    const second = p.service()
    p.clock.ms += 9 * MINUTE
    second.observe(agent(p.chat), p.served(key(), { passed: [spent] }))
    await second.settled()
    expect(await p.lines(p.chat)).toEqual([SPENT_LINE])

    const third = p.service()
    p.clock.ms += MINUTE
    third.observe(agent(p.chat), p.served(claude()))
    await third.settled()
    expect(await p.lines(p.chat)).toEqual([SPENT_LINE, RETURN_LINE])
  })
})

describe("a line that cannot be written", () => {
  test("a failed save reaches no caller, records one warning and one count, and leaves the next request to say it", async () => {
    const log = Log.create({ service: "model-payer-notices" })
    using warn = spyOn(log, "warn").mockImplementation(() => {})
    let refuses = true
    const p = await project({ writer: (store) => {
      const writer = asAsyncEventWriter(store)
      return { ...writer, appendBatchGuarded: async (events) => { if (refuses) throw new Error("disk full"); return writer.appendBatchGuarded(events) } }
    } })
    const notices = p.service()
    for (let index = 0; index < 3; index++) notices.observe(agent(p.chat), p.served(key(), { passed: [spent] }))
    await notices.settled()
    expect(warn.mock.calls).toEqual([
      ["model payer not recorded", { owner: "session:chat", error: "disk full" }],
      ["model payer not recorded again", { error: "disk full", count: 2, windowMs: expect.any(Number) }],
    ])
    expect(await p.lines(p.chat)).toEqual([])
    expect(p.payers(p.chat)).toEqual([])

    refuses = false
    notices.observe(agent(p.chat), p.served(key(), { passed: [spent] }))
    await notices.settled()
    expect(await p.lines(p.chat)).toEqual([SPENT_LINE])
    expect(p.payers(p.chat)).toHaveLength(1)
  })

  test("a deleted chat gets no line and no record", async () => {
    const log = Log.create({ service: "model-payer-notices" })
    using warn = spyOn(log, "warn").mockImplementation(() => {})
    const p = await project()
    const notices = p.service()
    notices.observe(agent(p.chat), p.served(claude()))
    await notices.settled()
    await finalizeTestSessionDeletion(p.manager, p.chat)
    const position = p.store.currentPosition()
    p.clock.ms += MINUTE
    notices.observe(agent(p.chat), p.served(key(), { passed: [spent] }))
    p.service().observe(agent(p.chat), p.served(key(), { passed: [spent] }))
    await notices.settled()
    expect(p.store.currentPosition()).toBe(position)
    expect(warn).not.toHaveBeenCalled()
  })
})
