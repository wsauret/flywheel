import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { FrontendMutationSchema, RuntimeQuerySchema } from "../../../src/protocol/rpc/runtime-protocol-schemas.js"
import { decodeRuntimeUiPatch } from "../../helpers/runtime-ui-patch.js"
import { workflowsProtocol, workflowLiveCursor } from "../../../src/protocol/modules/workflows.js"
import { cursorKey } from "../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { readWorkflowModelSettings } from "../../../src/protocol/client/work/workflow/workflow-model-settings.js"
import { runtimeQuery } from "../../helpers/runtime-dispatch.js"

describe("workflow control wire contract", () => {
  it("starts each model section at the first phase with an available assignment", async () => {
    const records = ["reviews", "triage", "checks", "fix"].map(phaseId => ({
      phaseId, definitionId: phaseId, roleId: phaseId, ...(phaseId === "fix" ? {} : { section: "review" }),
    }))
    const codec = workflowsProtocol.queries[0].result
    let missing = 1
    const query = runtimeQuery({
      "workflow.modelRecords": () => Schema.decodeUnknownSync(codec)(Schema.encodeSync(codec)({ records })),
      modelAssignments: ({ slots }) => slots.slice(missing).map(slot => ({
        slot, label: slot.roleId, model: "m", modelSource: "default" as const, matchesInheritedPair: true, configured: { kind: "absent" as const },
      })),
    })
    const settings = await readWorkflowModelSettings({ query }, "run")
    expect(settings.phases.map(({ rows, ...phase }) => ({ ...phase, seats: rows.map(row => row.slot.roleId) }))).toEqual([
      { phaseId: "triage", section: "review", sectionStart: true, seats: ["triage"] },
      { phaseId: "checks", section: "review", seats: ["checks"] },
      { phaseId: "fix", seats: ["fix"] },
    ])
    missing = 0
    const restored = await readWorkflowModelSettings({ query }, "run")
    expect(restored.phases.filter(phase => phase.sectionStart).map(phase => phase.phaseId)).toEqual(["reviews"])
  })
  for (const type of ["workflow.interrupt", "workflow.resume"] as const) {
    it(`${type} preserves targets and accepts whole-workflow controls`, () => {
      const decode = Schema.decodeUnknownSync(FrontendMutationSchema)
      for (const targets of [undefined, [], ["json"]]) {
        const input = { type, workflowId: "workflow", ...(targets === undefined ? {} : { targets }) }
        expect(decode(input)).toEqual(input)
      }
      expect(() => decode({ type, workflowId: "workflow", targets: [""] })).toThrow()
      expect(() => decode({ type, sessionId: "workflow" })).toThrow()
    })
  }
  it("preserves an attempt's original park time in the workflow's live state", () => {
    const patch = { kind: "workflow_live.changed", agents: [{ attemptId: "json", sessionId: "member", operations: 2, interruptedAt: 1000, duration: 0, revision: 4 }] } as const
    const codec = workflowsProtocol.domains[2].patch
    const encoded = Schema.encodeUnknownSync(codec)(patch)
    expect(Schema.decodeUnknownSync(codec)(encoded)).toEqual(patch)
  })
  it("routes workflow reads without a session alias and isolates equal ids on different owners", () => {
    const decode = Schema.decodeUnknownSync(RuntimeQuerySchema)
    for (const type of ["workflowDetail", "workflowViewSnapshot", "workflowLiveSnapshot"] as const) {
      expect(decode({ type, workflowId: "shared" })).toEqual({ type, workflowId: "shared" })
      expect(() => decode({ type, sessionIds: ["shared"] })).toThrow()
    }
    const patch = { cursor: workflowLiveCursor("shared"), position: 1, prevPosition: 0, payload: { kind: "workflow_live.changed", agents: [], order: [] } } as const
    expect(decodeRuntimeUiPatch(patch)).toEqual(patch)
    expect(cursorKey(patch.cursor)).not.toBe(cursorKey({ scope: "session", domain: "output", sessionId: "shared" }))
    expect(() => decodeRuntimeUiPatch({ ...patch, cursor: { scope: "session", domain: "workflow_live", sessionId: "shared" } })).toThrow()
  })
})
