import { expect, test } from "bun:test"
import { liveChildRun } from "../../../../../src/orchestration/session/control/live-session-control.js"
import { makeContext, TEST_RATIONALE } from "../../agent-runtime/subagent/_fixtures.js"
import { childIds, createRoot, heldRunner, subagentChildHarnesses } from "./_subagent-child-fixtures.js"
import { projectFolders } from "../../../../helpers/directories.js"

const createHarness = subagentChildHarnesses()

test("resumes with its recorded tools, and lends its saved scripts only what its persona grants now", async () => {
  const runner = heldRunner()
  const harness = createHarness(runner.createAgent)
  const root = await createRoot(harness.manager)
  const context = makeContext({ ...projectFolders(harness.projectRoot), executionCwd: harness.projectRoot, conversationId: root.conversationId })
  const persona = (tools: string[]) => ({ agentRegistry: new Map([["explorer", { kind: "persona", name: "explorer", description: "Inspects.", role: "explorer", tools, systemPrompt: "Inspect", maxTurns: 10 } as const]]) })
  try {
    await harness.tool(root.sessionId, persona(["read", "code", "web"])).execute({ persona: "explorer", prompt: "Inspect.", rationale: TEST_RATIONALE }, context)
    const [child = ""] = await childIds(harness.manager, root.sessionId)
    await liveChildRun(harness.reader, child)?.child.interrupt("person")
    const result = await harness.tool(root.sessionId, persona(["read", "code"])).processResume(child, { ...context, toolUseId: "resume" })
    expect(result.outcome).toBe("ok")
    const [first, resumed] = runner.options
    expect(first?.savedWorkToolGrant).toBeUndefined()
    expect(resumed?.toolGrant).toEqual([...first?.toolGrant ?? []])
    expect(resumed?.toolGrant).toContain("web")
    expect(resumed?.savedWorkToolGrant).toEqual([...first?.toolGrant ?? []].filter((name) => name !== "web"))
    await liveChildRun(harness.reader, child)?.child.interrupt("person")
  } finally { await harness.close() }
})
