import { afterEach, describe, expect, test } from "bun:test"
import { asAsyncEventReadSurface } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js"
import { resolveSessionSettings } from "../../../../../../src/orchestration/config/models/session-role-resolver.js"
import { resolveWorkflowAgentRole, roleSlot } from "../../../../../../src/orchestration/config/models/role-selection.js"
import { pickerEligibility } from "../../model-assignment-service-fixtures.js"
import { pathSetup } from "../../../workflow-host/_path-launch-fixtures.js"
import { cleanupProjectRoots } from "../../../workflow-host/_workflow-controller-fixtures.js"
import { workflowRunReader } from "../../../../../../src/orchestration/module-contract/module-catalog.js"
import { declaredAgentRecords } from "../../../../../../src/workflows/run/declared-agent-records.js"
import { parseBriefRoleId } from "../../../../../../src/protocol/auth/brief-role-id.js"
import { ABSENT, FULL_AVAILABILITY, modelAssignmentHarness } from "./_model-assignment-service-harness.js"

const { compoundService } = modelAssignmentHarness()

/** A run of named agents whose file sets their pair, and a phase of one agent
 *  whose file sets none. */
const REVIEW = `id: review-routes
name: Review routes
description: Review the routes.
phases:
  - phase: survey
    brief: List every route in src/routes.
  - phase: check
    agents: [security, style]
    brief: Check each route.
    model: gpt-5.5
    effort: low
`

describe("workflow run scope", () => {
  afterEach(cleanupProjectRoots)

  async function launchedRun() {
    const setup = await pathSetup()
    setup.write("review.workflow.yaml", REVIEW)
    const launched = await setup.launch("scratch/workflows/review.workflow.yaml")
    if ("error" in launched) throw new Error(launched.error)
    const reader = asAsyncEventReadSurface(setup.store)
    const runs = workflowRunReader(reader)
    const records = declaredAgentRecords(await runs.readDefinitionLineage(launched.workflowId), "review-routes")
    const { service } = await compoundService(setup.manager, undefined, FULL_AVAILABILITY, pickerEligibility(), () => composeFirstPartyModules(), reader)
    const seat = (definitionId: string) => roleSlot(records.find((record) => record.definitionId === definitionId)?.roleId ?? "")
    const roles = async () => (await runs.read(launched.workflowId))?.roleAssignments
    return { service, scope: { kind: "workflow" as const, workflowId: launched.workflowId }, records, seat, roles }
  }

  test("lists each declared record once by phase, with who set its pair, before any agent starts", async () => {
    const { service, scope, records, seat } = await launchedRun()
    expect(records.map(({ phaseId, definitionId }) => [phaseId, definitionId])).toEqual([["survey", "survey"], ["check", "security"], ["check", "style"]])
    const rows = await service.loadAssignments({ scope, slots: records.map(({ roleId }) => roleSlot(roleId)) })
    expect(rows.map(({ label, model, effort, modelSource }) => ({ label, model, effort, modelSource }))).toEqual([
      // The file sets no pair for survey, so the profile's Workflow Agent default serves it.
      { label: "survey", model: "gpt-5-mini", effort: "medium", modelSource: "default" },
      { label: "security", model: "gpt-5.5", effort: "low", modelSource: "default" },
      { label: "style", model: "gpt-5.5", effort: "low", modelSource: "default" },
    ])
    expect((await service.listModelOptions({ scope, slot: seat("security") })).some((option) => option.inherit)).toBe(true)
  })

  test("a save writes the run's choice for the record, which an agent that starts later resolves to, and Inherit clears it", async () => {
    const { service, scope, seat, roles } = await launchedRun()
    const slot = seat("security")
    const saved = await service.saveEffort({ scope, slot, model: "gpt-5-mini", effort: "high", expected: ABSENT })
    expect(saved.label).toBe("security")
    const current = await roles()
    expect(current?.overrides[slot.roleId]).toEqual({ model: "gpt-5-mini", effort: "high" })
    const [row, sibling] = await service.loadAssignments({ scope, slots: [slot, seat("style")] })
    expect(row).toMatchObject({ model: "gpt-5-mini", effort: "high", modelSource: "explicit", matchesInheritedPair: false })
    expect(sibling).toMatchObject({ model: "gpt-5.5", effort: "low", modelSource: "default" })

    // The resolution of an agent's start: its own empty settings under the run's.
    const started = async (definitionId: string) => {
      const resolved = await resolveSessionSettings({ defaults: {}, overrides: {} }, {}, async (roleId, setting) => setting.model === undefined || setting.effort === undefined ? undefined : { roleId, model: setting.model, effort: setting.effort }, [], undefined, await roles())
      const briefId = parseBriefRoleId(seat(definitionId).roleId)?.briefId ?? ""
      const agent = resolveWorkflowAgentRole({ briefId, definitionId }, resolved)
      return agent && [agent.model, agent.effort]
    }
    expect(await started("security")).toEqual(["gpt-5-mini", "high"])
    expect(await started("style")).toEqual(["gpt-5.5", "low"])

    await service.saveEffort({ scope, slot, model: null, effort: null, expected: ABSENT })
    expect((await roles())?.overrides[slot.roleId]).toBeUndefined()
    expect(await started("security")).toEqual(["gpt-5.5", "low"])
  })

  test("a reset clears the person's choices of the named records only, and keeps the workflow's defaults", async () => {
    const { service, scope, seat, roles } = await launchedRun()
    await service.saveEffort({ scope, slot: seat("security"), model: "gpt-5-mini", effort: "high", expected: ABSENT })
    await service.saveEffort({ scope, slot: seat("style"), model: "gpt-5-mini", effort: "high", expected: ABSENT })
    const defaults = (await roles())?.defaults
    const result = await service.resetDefaults({ scope, slots: [seat("security")], expected: {} })
    expect(result.rows).toMatchObject([{ label: "security", model: "gpt-5.5", effort: "low", modelSource: "default" }])
    expect((await roles())?.overrides).toEqual({ [seat("style").roleId]: { model: "gpt-5-mini", effort: "high" } })
    expect((await roles())?.defaults).toEqual(defaults)
  })

  test("refuses a seat that the run declares no record for", async () => {
    const { service, scope, roles } = await launchedRun()
    const before = await roles()
    const unknown = roleSlot("brief.check.at.missing")
    await expect(service.saveEffort({ scope, slot: unknown, model: "gpt-5-mini", effort: "high", expected: ABSENT })).rejects.toThrow("declares no agent record")
    await expect(service.loadAssignments({ scope, slots: [unknown] })).rejects.toThrow("declares no agent record")
    expect(await roles()).toEqual(before)
  })
})
