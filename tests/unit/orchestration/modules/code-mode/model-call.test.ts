import { describe, expect, it, spyOn } from "bun:test"
import { DebugLog } from "../../../../../src/infra/diagnostics/debug-log.js"
import { isRecord } from "../../../../../src/infra/guards/record.js"
import { OutputProjector } from "../../../../../src/infra/substrate/output/projector/output-projector.js"
import { createToolResultDisplayMetaCursorReader } from "../../../../../src/orchestration/session/conversation/transcript/tool-result-meta.js"
import type { ExecutionEnvironment } from "../../../../../src/orchestration/agent-runtime/tools/environment/execution-environment.js"
import { LOCAL_ENVIRONMENT } from "../../../../../src/orchestration/agent-runtime/tools/environment/local-environment.js"
import { modelCallWith } from "../../../../../src/orchestration/modules/code-mode/model-call.js"
import { codeModeServices } from "../../../../helpers/code-mode-worker.js"
import { CALL_MODEL, modelCallHarnesses, ROOT, SESSION } from "./_model-call-fixtures.js"

const services = codeModeServices()
const open = modelCallHarnesses(() => services())

const SCHEMA = `{ type: "object", properties: { kind: { type: "string", enum: ["bug", "feature"] } }, required: ["kind"], additionalProperties: false }`

describe("llm() in a script", () => {
  it("tells the agent that it is for a few calls, and names the workflow only in a tree that has one", () => {
    const guide = (workflows: boolean): string => modelCallWith(async () => ({ outcome: "ok", content: "" }), (term) => workflows && term === "workflow").description
    expect(guide(true)).toContain("It is for a one-off judgement or a few calls. For model work over many items, use a workflow, so that the person sees and controls it.")
    expect(guide(false)).toContain("It is for a one-off judgement or a few calls. Ask the person before model work over many items.")
    expect(guide(false)).not.toContain("workflow")
  })

  it("gives parallel calls their text, on the role of these calls, with the requests and the priced usage on the session of the script", async () => {
    const fixture = open(({ text }) => text.includes("ONE") ? "first" : "second")
    try {
      const result = await fixture.script(`return await Promise.all([llm("ONE", { system: "Be brief." }), llm("TWO\\nmore")])`)
      expect(JSON.parse(result)).toEqual(["first", "second"])
      expect(fixture.sent.map(({ model }) => model)).toEqual([CALL_MODEL, CALL_MODEL])
      const [one, two] = fixture.sent
      expect(one?.system).toBe(two?.system ?? "")
      expect(one?.system).not.toContain("Be brief.")
      expect(one?.text).toContain("<instructions>\\nBe brief.\\n</instructions>")
      expect(two?.text).not.toContain("ONE")
      expect(fixture.sent.map(({ text }) => text.includes("run it"))).toEqual([false, false])
      // Like every side call of the tree, it is advertised the tree's tools and told to call none.
      expect(one?.tools).toContain("bash")
      expect(one?.text).toContain("Call no tools. Every tool call is refused; answer in text.")
      expect(fixture.sent.map(({ cacheGroup }) => cacheGroup)).toEqual([ROOT, ROOT])

      // The conversation holds the script and its one result, and no text of the calls.
      expect(fixture.conversation.map(({ kind }) => kind)).toEqual(["assistant", "toolResult", "assistant"])
      expect(JSON.stringify(fixture.conversation)).not.toContain("<prompt>")
      const requests = fixture.facts("model.requested").filter(({ payload }) => payload.model === CALL_MODEL)
      expect(requests).toHaveLength(2)
      const usage = fixture.facts("model.usage.measured").filter(({ payload }) => payload.model === CALL_MODEL)
      expect(usage.map(({ payload }) => payload.price)).toEqual([expect.objectContaining({ kind: "priced", estimatedUsd: 0.5 }), expect.objectContaining({ kind: "priced", estimatedUsd: 0.5 })])
      expect(fixture.ledger.filter(({ model }) => model === CALL_MODEL)).toHaveLength(2)
      const calls = fixture.facts("tool.input.completed").filter(({ payload }) => payload.toolName === "llm")
      expect(calls.map(({ payload }) => payload.toolUseId)).toEqual(["script1#1", "script1#2"])
    } finally { await fixture.close() }
  })

  it("stores the tools and the system prompt of its requests once, and every request still resolves to them", async () => {
    const fixture = open(() => "answer")
    try {
      await fixture.script(`for (const item of ["a", "b", "c"]) await llm(item)`)
      const requests = fixture.audit().filter(({ request }) => request?.model === CALL_MODEL)
      expect(requests.map(({ toolSurface }) => toolSurface?.tools.some(({ name }) => name === "bash"))).toEqual([true, true, true])
      const own = new Set(requests.map(({ requestId }) => requestId))
      const stored = [...fixture.facts("tool_surface.selected"), ...fixture.facts("prompt.assembled").filter(({ payload }) => payload.systemPrompt !== undefined)].filter(({ payload }) => own.has(String(payload.requestId)))
      expect(stored.map(({ type }) => type)).toEqual(["tool_surface.selected", "prompt.assembled"])
    } finally { await fixture.close() }
  })

  it("records what each request sent, without the credentials that the script passed", async () => {
    const answers = ["not JSON", "{\"kind\": \"bug\"}"]
    const fixture = open(() => answers.shift() ?? "")
    try {
      await fixture.script(`await llm("Classify sk-ant-api03-abcdefghijklmnopqrstuvwxyz", { schema: ${SCHEMA} })`)
      const rebuilt = await fixture.rebuilt()
      expect(rebuilt.map(({ verified }) => verified)).toEqual([true, true])
      expect(rebuilt.map(({ messages }) => messages)).toEqual(fixture.sent.map(({ messages }) => [...messages]))
      expect(JSON.stringify(rebuilt)).toContain("Classify [redacted secret]")
    } finally { await fixture.close() }
  })

  it("asks again with the problems until the answer matches the schema, and gives the script the checked value", async () => {
    const answers = [`{"kind": "bug", "why": "the "save" button fails"}`, "```json\n{\"kind\": \"chore\"}\n```", "{\"kind\": \"bug\"}"]
    const fixture = open(() => answers.shift() ?? "")
    try {
      expect(await fixture.script(`return (await llm("Classify", { schema: ${SCHEMA} })).kind + "!"`)).toBe("bug!")
      expect(fixture.sent).toHaveLength(3)
      expect(fixture.sent[0]?.text).not.toContain("<problems>")
      expect(fixture.sent[1]?.text).toContain("the answer is not one JSON object")
      expect(fixture.sent[1]?.text).toContain("unescaped quote inside a string")
      expect(fixture.sent[2]?.text).toContain("- kind:")
      expect(fixture.sent[2]?.text).toContain("Classify")
    } finally { await fixture.close() }
  })

  it("unwraps the answer of a schema whose root is not an object", async () => {
    const fixture = open(() => `{"value": ["a", "b"]}`)
    try {
      expect(JSON.parse(await fixture.script(`return await llm("List", { schema: { type: "array", items: { type: "string" } } })`))).toEqual(["a", "b"])
    } finally { await fixture.close() }
  })

  it("rejects with the problems after three answers that do not match, and before any request for a schema that cannot check", async () => {
    const fixture = open(() => "{}")
    try {
      const result = await fixture.script(`const messages = []
for (const schema of [${SCHEMA}, { type: "text" }]) await llm("Classify", { schema }).catch((error) => messages.push(error.message))
return messages`)
      const [mismatch, unusable] = JSON.parse(result)
      expect(mismatch).toContain("after 3 attempts:\n- kind:")
      expect(unusable).toContain("schema is not a valid JSON Schema")
      expect(fixture.sent).toHaveLength(3)
    } finally { await fixture.close() }
  })

  it.each([
    [`llm("x", { model: "big", effort: "low" })`, "has no option model, effort. Its options are system, schema, label."],
    [`llm("  ")`, "needs a prompt string that is not empty"],
  ])("refuses %s before a call", async (call, problem) => {
    const fixture = open(() => "never")
    try {
      expect(await fixture.script(`return await ${call}.catch((error) => error.message)`)).toContain(`llm(prompt, options?) ${problem}`)
      expect(fixture.sent).toEqual([])
    } finally { await fixture.close() }
  })

  it("rejects with the reason of a request that failed, and with a word on an empty answer", async () => {
    const fixture = open(({ text }) => text.includes("EMPTY") ? "" : Object.assign(new Error("400 the request was rejected"), { status: 400 }))
    try {
      const result = await fixture.script(`return (await Promise.allSettled([llm("FAILS"), llm("EMPTY")])).map(({ reason }) => reason.message)`)
      const [failure, empty] = JSON.parse(result)
      expect(failure).toContain("the request was rejected")
      expect(empty).toContain("the answer was empty")
      expect(fixture.sent).toHaveLength(2)
    } finally { await fixture.close() }
  })

  it("counts every attempt in the calling agent's budget, and refuses the next one before it is sent", async () => {
    // The budget of three holds the request that made the script and two attempts.
    const fixture = open(() => "{}")
    try {
      const result = await fixture.script(`return await llm("Classify", { schema: ${SCHEMA} }).catch((error) => error.message)`, { budget: 3 })
      expect(result).toContain("this agent has used its budget of model requests")
      expect(result).toContain("- kind:")
      expect(fixture.sent).toHaveLength(2)
      expect(JSON.stringify(fixture.agentRequests.at(-1)?.messages)).toContain("Budget exhausted (3 LLM calls used)")
    } finally { await fixture.close() }
  })

  it("charges each request that the provider walk sends for one call, and does not send the one that the budget refuses", async () => {
    const outage = () => Object.assign(new Error("502 bad gateway"), { status: 502 })
    const replies = [outage(), "answer"]
    const served = open(() => replies.shift() ?? "never")
    try {
      expect(await served.script(`return await llm("A")`, { budget: 3 })).toBe("answer")
      expect(served.sent).toHaveLength(2)
      expect(JSON.stringify(served.agentRequests.at(-1)?.messages)).toContain("Budget exhausted (3 LLM calls used)")
    } finally { await served.close() }
    const refused = open(outage)
    try {
      expect(await refused.script(`return await llm("A").catch((error) => error.message)`, { budget: 2 })).toContain("this agent has used its budget of model requests")
      expect(refused.sent).toHaveLength(1)
      const requests = new Set(refused.facts("model.requested").filter(({ payload }) => payload.model === CALL_MODEL).map(({ payload }) => payload.requestId))
      expect(refused.facts("model.request.dispatched").filter(({ payload }) => requests.has(payload.requestId))).toHaveLength(1)
      expect(JSON.stringify(refused.agentRequests.at(-1)?.messages)).toContain("Budget exhausted (2 LLM calls used)")
    } finally { await refused.close() }
  })

  it("lets only one of two parallel calls take the last request of the budget", async () => {
    const fixture = open(() => "answer")
    try {
      const result = await fixture.script(`return (await Promise.allSettled([llm("A"), llm("B")])).map(({ status }) => status)`, { budget: 2 })
      expect(JSON.parse(result).toSorted()).toEqual(["fulfilled", "rejected"])
      expect(fixture.sent).toHaveLength(1)
    } finally { await fixture.close() }
  })

  it("shows one row with the label and the model that answered, without the prompt or the answer, live and reopened", async () => {
    const fixture = open(() => "SECRET-ANSWER")
    try {
      await fixture.script(`await llm("  Classify the note\\nSECRET-NOTE"); await llm("x", { label: "Sort the list" }); return 1`)
      const history = (await createToolResultDisplayMetaCursorReader(fixture.reader, SESSION).replay()).children("script1", { executionCwd: "/scratch", idSuffix: "", presentation: "execute" })
      const reopened = [await history.readBlock(0), await history.readBlock(1)]
      const live = new OutputProjector({ executionCwd: "/scratch" })
      live.apply({ type: "tool-use", toolUseId: "script1", name: "code", input: { input: "" }, timestamp: 1 })
      const recorded = [fixture.facts("tool.input.completed"), fixture.facts("tool.result.recorded")].map((facts) => facts.filter(({ payload }) => payload.parentToolUseId === "script1"))
      for (const { payload } of recorded[0] ?? []) live.apply({ type: "tool-input-complete", toolUseId: String(payload.toolUseId), name: String(payload.toolName), input: isRecord(payload.input) ? payload.input : {}, timestamp: 2, parentToolUseId: "script1", nestedInCode: true })
      for (const { payload } of recorded[1] ?? []) live.apply({ type: "tool-result", toolUseId: String(payload.toolUseId), outcome: "ok", content: [{ type: "text", text: "SECRET-ANSWER" }], details: payload.details, source: "render", timestamp: 3, parentToolUseId: "script1" })
      for (const rows of [reopened, live.getBlocks().slice(1)]) {
        expect(rows).toMatchObject([
          { status: "completed", presentation: { name: "Model Call", detail: `Classify the note (${CALL_MODEL})` } },
          { status: "completed", presentation: { name: "Model Call", detail: `Sort the list (${CALL_MODEL})` } },
        ])
        expect(JSON.stringify(rows)).not.toContain("SECRET")
      }
    } finally { await fixture.close() }
  })

  it("sends the script's text and the refusal of the tools, and nothing about the host", async () => {
    const fixture = open(() => "answer")
    try {
      await fixture.script(`return await llm("Classify", { system: "Be brief." })`)
      expect(fixture.sent[0]?.messages.map((message) => message.kind === "user" ? message.content : message.kind)).toEqual([
        "<instructions>\nBe brief.\n</instructions>\n\n<prompt>\nClassify\n</prompt>",
        expect.stringContaining("Call no tools. Every tool call is refused; answer in text."),
      ])
      expect(fixture.sent[0]?.text).not.toContain("/scratch/model-call")
      expect(fixture.sent[0]?.text).not.toContain("<system-reminder>")
    } finally { await fixture.close() }
  })

  it.each([
    [400, 1, []],
    // Each retry is a request of its own, and the walk then records that no provider is left.
    [502, 4, ["log.warn"]],
  ])("keeps a provider's words out of the log, and records each failure of status %d once", async (status, requests, walk) => {
    const fixture = open(({ text }) => Object.assign(new Error(`${status} cannot read ${text}`), { status }))
    using record = spyOn(DebugLog, "record").mockImplementation(() => {})
    using _open = spyOn(DebugLog, "isOpen").mockReturnValue(true)
    try {
      expect(await fixture.script(`return await llm("MARKER").catch((error) => error.message)`)).toContain("MARKER")
      const records = record.mock.calls.map(([entry]) => entry)
      expect(records.filter((entry) => JSON.stringify(entry).includes("MARKER"))).toEqual([])
      expect(records.filter(({ type, notable }) => type === "log.warn" || type === "log.error" || notable === true).map(({ type }) => type)).toEqual([...Array.from({ length: requests }, () => "model.stream.completed"), ...walk])
    } finally { await fixture.close() }
  })

  it("uses no part of the environment that the calling agent works in", async () => {
    const usesDuring = async (script: string): Promise<string[]> => {
      const uses: string[] = []
      const executionEnvironment = new Proxy(LOCAL_ENVIRONMENT, {
        get(target, member: keyof ExecutionEnvironment) {
          uses.push(member)
          return target[member]
        },
      })
      const fixture = open(() => "answer", { executionEnvironment })
      try {
        expect(await fixture.script(script)).toBe("answer")
        return uses
      } finally { await fixture.close() }
    }
    const agentAlone = await usesDuring(`return "answer"`)
    expect(agentAlone).toContain("tool")
    expect(await usesDuring(`return await llm("A")`)).toEqual(agentAlone)
  })

  it("records a call that fails before a request once, without its text", async () => {
    const fixture = open(() => "never", { offersCallModel: false })
    using record = spyOn(DebugLog, "record").mockImplementation(() => {})
    using _open = spyOn(DebugLog, "isOpen").mockReturnValue(true)
    try {
      expect(await fixture.script(`return await llm("MARKER").catch((error) => error.message)`)).toContain("llm() got no answer")
      expect(fixture.sent).toEqual([])
      const loud = record.mock.calls.map(([entry]) => entry).filter(({ type, notable }) => type === "log.warn" || type === "log.error" || notable === true)
      expect(loud.map(({ payload }) => payload)).toEqual([expect.objectContaining({ message: "script model call failed before a request", toolUseId: "script1#1" })])
      expect(JSON.stringify(record.mock.calls)).not.toContain("MARKER")
    } finally { await fixture.close() }
  })

  it("names a call by its label alone in live progress and in the call list of a failed script", async () => {
    const fixture = open(() => "answer")
    try {
      const result = await fixture.script(`const note = ["PRIVATE", "NOTE"].join("-")
await llm("Classify the note\\n" + note, { system: ["PRIVATE", "RULE"].join("-") })
throw new Error("later")`)
      expect(result).toContain(`- llm({"label":"Classify the note"})`)
      expect(fixture.live.join("\n")).toContain(`-> llm {\\"label\\":\\"Classify the note\\"}`)
      for (const shown of [result, ...fixture.live]) for (const text of ["PRIVATE-NOTE", "PRIVATE-RULE"]) expect(shown).not.toContain(text)
      expect(fixture.facts("tool.input.completed").find(({ payload }) => payload.toolName === "llm")?.payload.input).toEqual({ label: "Classify the note", prompt: "Classify the note\nPRIVATE-NOTE", system: "PRIVATE-RULE" })
    } finally { await fixture.close() }
  })

  it("labels a call with the redacted start of its prompt, also when its label is blank", async () => {
    // The first 80 bytes of the token match no credential pattern, because they hold no dot.
    const credential = `eyJ${"a".repeat(100)}.${"b".repeat(20)}.${"c".repeat(20)}`
    const fixture = open(() => "answer")
    try {
      await fixture.script(`await llm(${JSON.stringify(`${credential} is the key`)}); await llm("Sort\\nthe list", { label: "  " }); return 1`)
      const labels = fixture.facts("tool.input.completed").filter(({ payload }) => payload.toolName === "llm").map(({ payload }) => isRecord(payload.input) ? payload.input.label : undefined)
      expect(labels).toEqual(["[redacted secret] is the key", "Sort"])
      expect(fixture.live.join("\n")).not.toContain("eyJ")
      expect(fixture.sent[0]?.text).not.toContain("eyJ")
    } finally { await fixture.close() }
  })

  it("names the nested call in the records of its request and of its usage", async () => {
    const fixture = open(() => "answer")
    try {
      await fixture.script(`await llm("A"); return await llm("B")`)
      const requests = fixture.audit().filter(({ request }) => request?.model === CALL_MODEL)
      expect(requests.map(({ prompt, usage }) => [prompt?.parentToolUseId, usage?.parentToolUseId])).toEqual([["script1#1", "script1#1"], ["script1#2", "script1#2"]])
    } finally { await fixture.close() }
  })

  it("cuts the request when the turn is interrupted", async () => {
    const turn = new AbortController()
    let cut = false
    const fixture = open((_request, signal) => {
      const answer = Promise.withResolvers<string>()
      signal?.addEventListener("abort", () => { cut = true; answer.reject(new DOMException("aborted", "AbortError")) }, { once: true })
      turn.abort()
      return answer.promise
    })
    try {
      await fixture.script(`return await llm("slow")`, { signal: turn.signal })
      expect(cut).toBe(true)
      expect(fixture.sent).toHaveLength(1)
      const outcomes = fixture.facts("tool.result.recorded").filter(({ payload }) => payload.toolUseId === "script1#1").map(({ payload }) => payload.outcome)
      expect(outcomes).toEqual(["interrupted"])
    } finally { await fixture.close() }
  })
})
