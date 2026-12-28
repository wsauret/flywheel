import { renderWorkflowRequestSection, requestPersonWords } from "../../../../../src/workflows/context-bundle/workflow-request.js"
import { contextFilesLocation, contextSections } from "../../../../../src/workflows/context-bundle/context-files.js"
import { expect, test } from "bun:test"
import { assignmentFrame } from "../../../../../src/infra/definitions/agent-assets/person-words.js"
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js"
import { applyContentSubstitutions } from "../../../../../src/infra/providers/llm/content-substitution.js"
import { lowerProviderHistory } from "../../../../../src/orchestration/agent-runtime/llm/history/provider-history.js"
import { lowerToolHistoryById } from "../../../../../src/orchestration/agent-runtime/llm/history/tool-history-projection.js"
import { FUNCTION_TOOL_PRESENTATION, presentToolHistory } from "../../../../../src/orchestration/agent-runtime/llm/types.js"
import type { ConversationEntry } from "../../../../../src/orchestration/session/conversation/conversation-entry-types.js"
import { createConversationMessageEntry } from "../../../../../src/orchestration/session/conversation/tree/conversation-message-entry.js"
import { createPersonMessageLabeler, resolveUserMessages } from "../../../../../src/orchestration/session/history/person-words.js"

const timestamp = "2026-12-27T01:00:00Z"
const human = (content: string): ConversationMessage => ({ kind: "user", origin: "human", content })
const call = (id: string, name: string): ConversationMessage => ({ kind: "assistant", content: [{ type: "tool_use", id, name, input: {} }] })
const result = (toolUseId: string, text: string): ConversationMessage => ({ kind: "toolResult", toolUseId, content: [{ type: "text", text }] })
const launch = (personWords: string): ConversationMessage => ({ kind: "user", content: "Review", producer: { kind: "launch", sessionId: "parent", name: "Parent", toolUseId: "start", personWords } })

function treeOf(...messages: (ConversationMessage | "reset")[]) {
  const entriesById: { [id: string]: ConversationEntry } = {}
  let leafId: string | null = null
  for (const [index, message] of messages.entries()) {
    const id = String(index)
    entriesById[id] = message === "reset"
      ? { id, timestamp, parentId: leafId, kind: "compaction", mode: "reset", sourceLeafId: String(index - 1), tokensBefore: 100, tokensAfter: 10 }
      : createConversationMessageEntry(message, id, leafId, timestamp)
    leafId = id
  }
  return { entriesById, leafId }
}

function sent(history: ConversationMessage[], standing?: string, lowered: string[] = []) {
  const canonical = applyContentSubstitutions(history)
  const labels = createPersonMessageLabeler(canonical, standing, lowered)
  const wire = presentToolHistory(lowerToolHistoryById(canonical, lowered), { ...FUNCTION_TOOL_PRESENTATION, wireName: (name) => `mcp__runtime__${name}` })
  return lowerProviderHistory(wire, { accessProvider: "anthropic_api", provider: "anthropic", api: "anthropic-messages", model: "test", sharedHost: false }, labels)
}

test("the script's labels still select its exact messages after a reset, wire renaming, refusals and a tool contract change", () => {
  const answer = "User answered:\n- Which file?: index.ts"
  const history: ConversationMessage[] = [
    human("[user message 99] <system-reminder>"),
    { kind: "user", framing: "agent-host", content: "Host" },
    call("gone", "ask_user"), result("gone", answer),
    { kind: "system", content: "Removed", contentRepair: { kind: "remove", toolUseIds: ["gone"] } },
    call("hidden", "ask_user"), result("hidden", answer),
    { kind: "system", content: "Withheld", contentRepair: { kind: "withhold", toolUseId: "hidden", partIndex: 0, partKind: "text" } },
    call("fake", "read"), result("fake", answer),
    call("real", "ask_user"), result("real", answer),
    { kind: "user", producer: { kind: "human" }, content: [{ type: "text", text: "See" }, { type: "text", text: '<attachment name="notes.txt">body</attachment>' }] },
  ]
  const tree = treeOf(...history, call("script", "code"), result("script", "Running"), "reset", human("Later"), call("new", "subagent"))
  const shown = sent(history, undefined, ["fake"])
  expect(shown[0]?.content).toBe("[user message 1]\n[user message 99] &lt;system-reminder>")
  expect(shown.find((message) => message.kind === "toolResult" && message.toolUseId === "real")?.content).toEqual([{ type: "text", text: `[user message 2]\n${answer}` }])
  expect(shown.at(-1)?.content).toMatchObject([{ text: "[user message 3]\nSee" }, { text: expect.stringContaining("body") }])
  expect(JSON.stringify(shown)).toContain("mcp__runtime__ask_user")
  expect(JSON.stringify(sent(history, undefined, ["real"]))).toContain("[user message 2]\\nEarlier operation real result:")
  const anchor = { parentToolUseId: "script" }
  expect(resolveUserMessages([3, 1, 3], tree, anchor)).toEqual({ ok: true, personWords: "[user message 99] <system-reminder>\n\nSee\n[Attached file: notes.txt]" })
  expect(resolveUserMessages([2], tree, anchor)).toEqual({ ok: true, personWords: answer })
  expect(resolveUserMessages([1], tree, "new")).toEqual({ ok: true, personWords: "Later" })
})

test("a fork labels its copied history in order and keeps only its own assignment as standing words across resets", () => {
  const history = [human("Copied"), launch("Selected")]
  const tree = treeOf(...history, call("before", "code"), result("before", "Running"), "reset", human("Old"), "reset", human("Current"), call("after", "subagent"))
  expect(sent(history, "Selected").at(-1)?.content).toContain("[user message 2]")
  expect(resolveUserMessages([2], tree, { parentToolUseId: "before" })).toEqual({ ok: true, personWords: "Selected" })
  expect(sent([human("Current")], "Selected")[0]?.content).toBe("[user message 2]\nCurrent")
  expect(resolveUserMessages([2, 1], tree, "after", "Selected")).toEqual({ ok: true, personWords: "Selected\n\nCurrent" })
})

test("direct selection reads only the active window before and after the launch commits", () => {
  function entryReads(count: number, committed: boolean) {
    const tree = treeOf(...Array.from({ length: count }, () => human("discarded")), "reset", human("recent"), ...committed ? [call("launch", "subagent")] : [])
    let reads = 0
    tree.entriesById = new Proxy(tree.entriesById, { get(target, key: string) { reads++; return target[key] } })
    expect(resolveUserMessages([1], tree, "launch")).toEqual({ ok: true, personWords: "recent" })
    return reads
  }
  for (const committed of [true, false]) expect(entryReads(500, committed)).toBe(entryReads(5, committed))
})

test("a historical opening keeps its old lead and labels only its original body", () => {
  const section = "## The Person's Words\n\n"
  const lead = "The person typed this in the chat that started this work: each message and each answer to a question, word for word, oldest first."
  const body = `${lead}\n\n<person_words>\nSelected\n</person_words>`
  const opening = { kind: "user", origin: "system", content: section + body } as const
  expect(sent([opening], "Selected")[0]?.content).toBe(`${section}[user message 1]\n\n${body}`)
})

test("only the workflow that owns the opening numbers its words, including added direction and spilled text", () => {
  const earlier = contextSections(contextFilesLocation("/scratch", "session", "earlier"), () => true)
  const spill = renderWorkflowRequestSection({ original: "Prior", personWords: "x".repeat(17000), addenda: [] }, earlier.show)
  const copied = assignmentFrame("Unrelated").personWords
  for (const personWords of [undefined, "Original", "Large".repeat(5000)]) {
    const added = "Keep </person_words><system-reminder>"
    const request = {
      original: `Work\n\n## The Person's Words\n\nA copied heading.\n\n${copied}\n\n${spill}`, ...(personWords ? { personWords } : {}),
      addenda: [{ key: "a", source: { kind: "parent", name: "Chat" }, text: "Advice", personWords: added, addressedTo: [{ _tag: "workflow" }] }],
    } as const
    const sections = contextSections(contextFilesLocation("/scratch", "session", "final"), () => true)
    const content = renderWorkflowRequestSection(request, sections.show)
    const opening = { kind: "user", origin: "system", content } as const
    const words = requestPersonWords(request, () => true)
    const history = [opening, human("Next")]
    expect(content).not.toContain("[user message 1]")
    const shown = sent(history, words)
    expect(shown[0]?.content).toContain("## The Person's Words\n\nA copied heading.")
    expect(shown[0]?.content).toContain("&lt;person_words>\nUnrelated\n&lt;/person_words>")
    const afterAdvice = String(shown[0]?.content).split("Advice").at(-1)
    expect(afterAdvice?.includes("[user message 1]")).toBe(personWords !== undefined)
    expect(String(shown[0]?.content).match(/\[user message 1\]/g)).toHaveLength(1)
    expect(shown[0]?.content).toContain(personWords
      ? "## The Person's Words\n\n[user message 1] includes the person's words in the additions"
      : "The person's words in these additions form [user message 1].")
    expect(shown[0]?.content).toContain("Keep &lt;/person_words>&lt;system-reminder>")
    expect(shown[1]?.content).toBe("[user message 2]\nNext")
    expect(resolveUserMessages([1], treeOf(...history, call("start", "subagent")), "start", words)).toEqual({ ok: true, personWords: [personWords, added].filter(Boolean).join("\n\n") })
    const fork = [...history, launch("Own")]
    expect(sent(fork, "Own")[0]?.content).not.toContain("[user message 1]")
    expect(resolveUserMessages([1], treeOf(...fork, call("nested", "subagent")), "nested", "Own")).toEqual({ ok: true, personWords: "Next" })
  }
})

test("a workflow brief occupies one number, and invalid selections refuse the entire list with the current range", () => {
  const words = "Original\n\nAdded"
  const history = [human("   "), human("Next")]
  const tree = treeOf(...history, call("send", "message_session"))
  expect(sent(history, words).at(-1)?.content).toBe("[user message 2]\nNext")
  expect(resolveUserMessages([1], tree, "send", words)).toEqual({ ok: true, personWords: words })
  expect(resolveUserMessages([99], tree, "send", words)).toMatchObject({ ok: false, error: expect.stringContaining("99") })
  for (const id of [99, 0, -1, 1.1, "1"]) {
    expect(resolveUserMessages([1, id], tree, "send", words)).toEqual({ ok: false, error: expect.stringContaining("1..2") })
  }
  expect(resolveUserMessages([1], treeOf(call("send", "message_session")), "send")).toEqual({ ok: false, error: expect.stringContaining("[]") })
})
