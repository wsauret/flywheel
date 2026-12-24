import { describe, expect, it } from "bun:test"
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js"
import type { AgentLoopOptions } from "../../../../../src/orchestration/agent-runtime/agent-loop-types.js"
import { renderSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js"
import type { AgentOptions } from "../../../../../src/orchestration/agent-runtime/types.js"
import { checkpointTestPersistences } from "../../../../helpers/checkpoint-store.js"
import { assembledRuntime, providerRuntime } from "../_runtime-assembly-harness.js"

const checkpointTestPersistence = checkpointTestPersistences()

describe("Persistent request assembly", () => {
  it("samples Persistent per session and request, restoring its own guidance after a fork, reset or model switch", async () => {
    const persistence = checkpointTestPersistence()
    const conversation: AgentOptions["conversation"] = {
      kind: "durable-tree",
      sessionId: "session",
      conversationId: "chat",
      priorMessages: [{ kind: "user", content: "work" }],
      reserveMessageId: async () => crypto.randomUUID(),
      append: () => {},
      captureCommittedForkMessages: async () => [],
      resolveLeafId: async () => "leaf",
      committedTree: async () => ({ leafId: null, entriesById: {} }),
    }
    const options = { ...persistence, sessionDir: "/session", conversation }
    const choose = (mode: "auto" | "on" | "off") =>
      persistence.sessionEventWriter.record({ type: "persistent.mode.changed", version: 1, actor: "flywheel", payload: { mode } })
    const history: ConversationMessage[] = [{ kind: "user", content: "start", origin: "human" }]
    const request = async (run: AgentLoopOptions, messages = history, afterPrompt?: () => ReturnType<typeof choose>) => {
      const runtime = providerRuntime(await run.tools.resolve())
      if (typeof run.systemPrompt !== "function") throw new TypeError("expected assembled prompt")
      const tiers = await run.systemPrompt(runtime.plannedAttempt, runtime.interactionProfile, messages)
      const prompt = renderSystemPrompt(tiers)
      await afterPrompt?.()
      const entries = await run.turnReminders?.(messages) ?? []
      messages.push(...entries)
      return { prompt, tiers, updates: entries.map(entry => entry.content).join("\n") }
    }

    const chat = await assembledRuntime("chat", options)
    const opening = await request(chat, history, () => choose("off"))
    expect(opening.updates).toContain('mode="persistent" state="on"')
    expect(opening.prompt).toContain("Persistent: Auto")
    const hop = await request(chat)
    expect(hop.prompt).toBe(opening.prompt)
    expect(hop.updates).toContain('The "persistent" part of your system prompt no longer applies')
    history.push({ kind: "user", content: "steer", origin: "human" })
    expect((await request(chat)).updates).toContain('mode="persistent" state="off"')

    await choose("on")
    history.push({ kind: "user", content: "continue", origin: "human" })
    const changed = await request(chat)
    expect(changed.prompt).toBe(opening.prompt)
    expect(changed.updates).toContain("Persistent: On")
    expect(changed.updates).toContain('mode="persistent" state="on"')
    const purposes = [
      { kind: "subagent", renderAs: "chat", parentToolUseId: "call" },
      { kind: "workflow-agent", briefScope: { briefId: "implement" }, workflowAttemptId: "step" },
    ] as const
    for (const purpose of purposes) {
      const sessionId = purpose.kind
      const child = checkpointTestPersistence({ kind: "session", sessionId })
      const messages = purpose.kind === "subagent" ? [...history] : []
      messages.push({ kind: "user", content: "assignment" })
      const run = await assembledRuntime("chat", {
        ...child, purpose, sessionDir: `/${sessionId}`,
        conversation: { ...conversation, sessionId, conversationId: sessionId, priorMessages: messages },
      })
      const initial = await request(run, messages)
      expect(initial.tiers.stable).not.toContain("Persistent:")
      expect(initial.tiers.session).toContain("Persistent: Auto")
      expect(initial.tiers.session).not.toContain("progress update")
      if (purpose.kind === "subagent") expect(initial.updates).toContain('The "persistent" part of your system prompt is current again')
      await child.sessionEventWriter.record({ type: "persistent.mode.changed", version: 1, actor: "flywheel", payload: { mode: "on" } })
      const next = await request(run, messages)
      expect(next.prompt).toBe(initial.prompt)
      expect(next.updates).toContain("Persistent: On")
      expect(next.updates).toContain("budget")
      expect((await request(run, messages)).updates).not.toContain("persistent")
    }
    const resumed = await request(await assembledRuntime("chat", options))
    expect(resumed.prompt).toBe(opening.prompt)
    expect(resumed.updates).not.toContain("persistent")

    const switched = await assembledRuntime("chat", { ...options, model: "other" })
    expect((await request(switched)).prompt).toContain("Persistent: On")
    await choose("auto")
    expect((await request(switched)).updates).toContain("Persistent: Auto")
    history.splice(0, history.length, { kind: "user", origin: "system", content: "Work so far" })
    switched.onContextReset?.()
    const compacted = await request(switched)
    expect(compacted.prompt).toContain("Persistent: Auto")
    expect(compacted.prompt).not.toContain("Persistent: On")
    expect(compacted.updates).not.toContain("persistent")
  })
})
