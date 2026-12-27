import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { handleSessionResume, type SessionResumeDeps } from "../../../../../src/orchestration/app-service/mutations/session-resume.js"
import { runtimeDispatchResultSchema } from "../../../../../src/protocol/rpc/runtime-dispatch-result-schemas.js"

type SessionKind = "chat" | "subagent" | "workflow-agent"

/** One runtime with a session of each kind, which records where each Resume went. */
function runtime(kinds: { readonly [sessionId: string]: SessionKind }, overrides: {
  readonly child?: SessionResumeDeps["modules"]["resume"]
  readonly chat?: SessionResumeDeps["supervisor"]["resumeChat"]
} = {}) {
  const resumed: { readonly by: "chat" | "module"; readonly sessionId: string; readonly kind?: SessionKind }[] = []
  const deps: SessionResumeDeps = {
    supervisor: {
      sessionKind: async (sessionId) => kinds[sessionId],
      resumeChat: async (sessionId) => {
        resumed.push({ by: "chat", sessionId })
        return overrides.chat?.(sessionId) ?? { ok: true }
      },
    },
    modules: {
      resume: async (kind, sessionId) => {
        resumed.push({ by: "module", kind, sessionId })
        return overrides.child?.(kind, sessionId) ?? { ok: true }
      },
    },
  }
  return { deps, resumed }
}

const resume = (sessionId: string, deps: SessionResumeDeps) => handleSessionResume({ type: "chat.resume", sessionId }, deps)

describe("chat.resume", () => {
  test("a Resume of a chat reaches its actor and never a module, and answers in the supervisor's words", async () => {
    const { deps, resumed } = runtime({ "chat-1": "chat" })

    expect(await resume("chat-1", deps)).toEqual({ ok: true, sessionId: "chat-1" })
    expect(resumed).toEqual([{ by: "chat", sessionId: "chat-1" }])
    const idle = await resume("chat-1", runtime({ "chat-1": "chat" }, { chat: async () => ({ ok: true, nothingToResume: true }) }).deps)
    const codec = runtimeDispatchResultSchema("chat.resume")
    expect(Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)(idle))).toEqual({ ok: true, sessionId: "chat-1", nothingToResume: true })
    expect(await resume("chat-1", runtime({ "chat-1": "chat" }, { chat: async () => ({ ok: false, reason: "Nothing to resume." }) }).deps)).toEqual({ ok: false, error: "Nothing to resume." })
  })

  // PI-INTERACTION-044: an agent view's Resume continues that agent. The
  // module can answer that the work is still starting, which this mutation's
  // published result does not carry.
  test("a Resume of a workflow agent's session reaches the owner of its kind and never the chat actor", async () => {
    const { deps, resumed } = runtime({ member: "workflow-agent" }, { child: async () => ({ ok: true, starting: true }) })
    const result = await resume("member", deps)
    const codec = runtimeDispatchResultSchema("chat.resume")

    expect(result).toEqual({ ok: true, sessionId: "member" })
    expect(Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)(result))).toEqual(result)
    const running = runtime({ member: "workflow-agent" }, { child: async () => ({ ok: true, nothingToResume: true }) })
    expect(await resume("member", running.deps)).toEqual({ ok: true, sessionId: "member", nothingToResume: true })
    expect(resumed).toEqual([{ by: "module", kind: "workflow-agent", sessionId: "member" }])
  })

  test("a refusal and a failure of the owner reach the person in the owner's words", async () => {
    const refused = runtime({ member: "workflow-agent" }, { child: async () => ({ ok: false, error: "\"t1\" has finished and reads no more messages" }) })
    expect(await resume("member", refused.deps)).toEqual({ ok: false, error: "\"t1\" has finished and reads no more messages" })

    const failed = runtime({ member: "workflow-agent" }, { child: async () => { throw new Error("Workflow flow has unreadable control") } })
    expect(await resume("member", failed.deps)).toEqual({ ok: false, error: "Workflow flow has unreadable control" })
  })

  test("a session that the runtime cannot find keeps the supervisor's answer", async () => {
    const { deps, resumed } = runtime({}, { chat: async (sessionId) => ({ ok: false, reason: `Session ${sessionId} is no longer available` }) })

    expect(await resume("gone", deps)).toEqual({ ok: false, error: "Session gone is no longer available" })
    expect(resumed).toEqual([{ by: "chat", sessionId: "gone" }])
  })
})
