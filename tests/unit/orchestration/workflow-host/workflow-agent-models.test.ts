import { expect, test } from "bun:test"
import { resolveWorkflowAgents } from "../../../../src/workflows/definitions/agent-resolution.js"
import { bindWorkflowAgentModels } from "../../../../src/orchestration/agent-runtime/request/roles/workflow-agent-models.js"
import { resolveSessionRoles } from "../../../../src/orchestration/agent-runtime/request/roles/session-roles.js"
import { resolveWorkflowAgentRole } from "../../../../src/orchestration/config/models/role-selection.js"
import { roleCapture } from "../../../helpers/role-capture.js"
import type { RoleSettings, RoleAssignmentSnapshot } from "../../../../src/orchestration/session/metadata/schemas.js"
import type { AgentRecordKeys } from "../../../../src/workflows/schema/workflow-schema.js"
import { createRoleAssignmentReader } from "../../../../src/orchestration/app-service/auth/models/role-assignment-projection.js"
import { sessionServingSelection } from "../../../../src/protocol/auth/role-protocol-types.js"
import { loadedWorkflow } from "../../../helpers/workflow-files.js"

/** The role reading that the role projection publishes for the member. */
async function publishedRoles(snapshot: RoleAssignmentSnapshot, capture: ReturnType<typeof roleCapture>, local: RoleAssignmentSnapshot = { defaults: {}, overrides: {} }) {
  const readRoles = createRoleAssignmentReader({
    readSession: async () => ({ kind: "workflow-agent", workflowMembership: { kind: "attempt", workflowId: "workflow", attemptId: "build" }, roleAssignments: local }),
    inheritedRoles: async () => snapshot,
    capture: async () => capture,
    personas: async () => new Map([["build", { id: "explorer", roles: ["explorer"] }]]),
    workflowSeat: async () => ({ briefId: "demo.build", definitionId: "build" }),
    childRole: async () => undefined,
    userDataRoot: "/scratch",
  })
  return await readRoles("workflow")
}

type ModelKeys = Pick<AgentRecordKeys, "model" | "effort">
function buildAgent(keys: ModelKeys = {}) {
  const workflow = loadedWorkflow({
    id: "demo", name: "Demo", description: "One agent.",
    phases: [{ phase: "build", name: "Build", brief: "Build the task.", ...keys }],
  })
  return { workflow, resolvedAgents: resolveWorkflowAgents(workflow) }
}
const { resolvedAgents } = buildAgent()
const agent = resolvedAgents.get("build")
if (!agent) throw new Error("The build phase must resolve")

test("a member's explicit pair stays local across run edits and agrees with its published serving seat", async () => {
  const capture = roleCapture(["local-model", "run-model", "next-model"])
  const local: RoleAssignmentSnapshot = { defaults: {}, overrides: {
    "brief.demo.build.at.build": { model: "local-model", effort: "low", providerOptions: { openai: { text_verbosity: "low" } } },
  } }
  for (const model of ["run-model", "next-model"]) {
    const inherited: RoleAssignmentSnapshot = { defaults: {}, overrides: { "brief.demo.build.at.build": { model, effort: "high" } } }
    const selected = resolveWorkflowAgentRole(agent, await resolveSessionRoles(local, capture, "/scratch", [], inherited))
    expect(selected).toMatchObject({ model: "local-model", effort: "low", providerOptions: { openai: { text_verbosity: "low" } } })
    const sibling = resolveWorkflowAgentRole(agent, await resolveSessionRoles({ defaults: {}, overrides: {} }, capture, "/scratch", [], inherited))
    expect(sibling).toMatchObject({ model, effort: "high" })
    const reading = await publishedRoles(inherited, capture, local)
    expect(sessionServingSelection(reading ?? undefined)).toMatchObject({ model: selected?.model, effort: selected?.effort })
    expect(reading?.serving?.slot).toEqual({ kind: "role", roleId: "brief.demo.build.at.build" })
  }
})

const cases: { readonly keys?: ModelKeys; readonly stored: RoleSettings }[] = [
  { stored: {} },
  { keys: { model: "mid" }, stored: { "brief.demo.build.at.build.model": { model: "mid" } } },
  { keys: { model: "lost-model", effort: "low" }, stored: { "brief.demo.build.at.build": { model: "lost-model", effort: "low" } } },
]
test.each(cases)("stores only authored launch fields: $keys", async ({ keys, stored }) => {
  const bound = await bindWorkflowAgentModels({
    ...buildAgent(keys),
    userDataRoot: "/scratch", capture: roleCapture(["gpt-6.1-sol"]), personas: new Map(),
  })
  expect(bound.roles).toEqual(stored)
  // A launch model that cannot serve stays the agent's model, and the agent waits for it (PI-MODEL-087).
  const lost = keys?.model === "lost-model"
  expect(bound.models.pairs).toEqual([{ model: lost ? "lost-model" : "gpt-6.1-sol", effort: keys?.effort ?? "medium", definitionIds: ["build"] }])
  const replay = await resolveSessionRoles({ defaults: bound.roles, overrides: {} }, roleCapture(["claude-opus-5.5"]), "/scratch")
  // A saved tier uses Workflow's first effort. Without a tier, Opus supplies its own effort.
  const replayEffort = keys?.effort ?? (keys?.model === "mid" ? "medium" : "high")
  expect(resolveWorkflowAgentRole(agent, replay)).toMatchObject({ model: lost ? "lost-model" : "claude-opus-5.5", effort: replayEffort })
})

test("resolves profile edits at resume, while an authored effort-only field stays fixed and is normalized", async () => {
  const bound = await bindWorkflowAgentModels({
    ...buildAgent({ effort: "max" }),
    userDataRoot: "/scratch", capture: roleCapture(["gpt-6.1-sol"]), personas: new Map(),
  })
  expect(bound.models.pairs).toEqual([{ model: "gpt-6.1-sol", effort: "high", definitionIds: ["build"] }])
  expect(bound.roles).toEqual({ "brief.demo.build.at.build.effort": { effort: "max" } })
  const replay = await resolveSessionRoles({ defaults: bound.roles, overrides: {} }, roleCapture(["next-model"], { "workflow-agent": { model: "next-model", effort: "low" } }), "/scratch")
  expect(resolveWorkflowAgentRole(agent, replay)).toMatchObject({ model: "next-model", effort: "high" })
})

test("previews an unauthored persona seat with the same coded pair as its worker", async () => {
  const definition = loadedWorkflow({
    id: "demo", name: "Demo", description: "One explorer.",
    phases: [{ phase: "explore", name: "Explore", brief: "Explore the task.", persona: "explorer" }],
  })
  const agents = resolveWorkflowAgents(definition)
  const capture = roleCapture(["gpt-6.2-sol", "gpt-6-luna"])
  const bound = await bindWorkflowAgentModels({
    workflow: definition, resolvedAgents: agents, userDataRoot: "/scratch", capture,
    personas: new Map([["explorer", {
      kind: "persona", name: "Explorer", description: "Explore.", maxTurns: 10,
      role: "explorer", systemPrompt: "Explore.", tools: [],
    }]]),
  })
  expect(bound.roles).toEqual({})
  expect(bound.models.pairs).toEqual([{ model: "gpt-6.2-sol", effort: "low", definitionIds: ["explore"] }])
  const worker = agents.get("explore")
  if (!worker) throw new Error("The explore phase must resolve")
  const roles = await resolveSessionRoles({ defaults: {}, overrides: {} }, capture, "/scratch", ["explorer"])
  expect(resolveWorkflowAgentRole(worker, roles, "explorer")).toMatchObject({ model: "gpt-6.2-sol", effort: "low" })
})

test("lists the agents whose serving model has no image input, and not one whose model no account serves", async () => {
  const workflow = loadedWorkflow({
    id: "demo", name: "Demo", description: "Three agents.",
    phases: [
      { phase: "look", name: "Look", brief: "Look at the image.", model: "text-model" },
      { phase: "scan", name: "Scan", brief: "Scan the image.", model: "image-model" },
      { phase: "wait", name: "Wait", brief: "Wait for the model.", model: "lost-model" },
    ],
  })
  const { eligibility, ...rest } = roleCapture(["text-model", "image-model"])
  if (!eligibility) throw new Error("The capture must hold its eligibility")
  const capture: ReturnType<typeof roleCapture> = { ...rest, eligibility: {
    ...eligibility,
    candidateOfferings: (candidate, model, allowTrainingRoutes) => eligibility.candidateOfferings(candidate, model, allowTrainingRoutes).map((offering) =>
      model === "image-model" && offering.resolvedModelMetadata
        ? { ...offering, resolvedModelMetadata: { ...offering.resolvedModelMetadata, modalities: { ...offering.resolvedModelMetadata.modalities, input: ["text", "image"] } } }
        : offering),
  } }
  const bound = await bindWorkflowAgentModels({ workflow, resolvedAgents: resolveWorkflowAgents(workflow), userDataRoot: "/scratch", capture, personas: new Map() })
  expect(bound.models.pairs.map(({ model }) => model)).toEqual(["text-model", "image-model", "lost-model"])
  expect(bound.models.withoutImageInput).toEqual(["look"])
})

test("the viewer and request resolver follow the same live record, persona, brief, and workflow seats", async () => {
  const snapshot = { defaults: {}, overrides: {
    chat: { model: "chat-model", effort: "low" },
    "brief.demo.build": { model: "brief-model", effort: "low" },
  } }
  const capture = roleCapture(["chat-model", "brief-model", "persona-model", "record-model", "workflow-model"], {
    "workflow-agent": { model: "workflow-model", effort: "medium" },
    explorer: { model: "persona-model", effort: "high" },
  })
  for (const overrides of [snapshot.overrides, { ...snapshot.overrides, "brief.demo.build.at.build": { model: "record-model", effort: "low" } }]) {
    const roles = await resolveSessionRoles({ ...snapshot, overrides }, capture, "/scratch", ["explorer"])
    const serving = resolveWorkflowAgentRole(agent, roles, "explorer")
    const displayed = sessionServingSelection(await publishedRoles({ ...snapshot, overrides }, capture) ?? undefined)
    expect(serving?.model).toBe("brief.demo.build.at.build" in overrides ? "record-model" : "persona-model")
    expect(displayed).toMatchObject({ model: serving?.model, effort: serving?.effort })
  }
})

test.each(["model", "effort"] as const)("an authored %s sets only that field, the persona's profile setting fills the other, and a person's persona setting wins", async (field) => {
  const defaults: RoleSettings = field === "model"
    ? { "brief.demo.build.at.build.model": { model: "record-model" } }
    : { "brief.demo.build.at.build.effort": { effort: "low" } }
  const providerOptions = { openai: { text_verbosity: "low" as const } }
  const capture = roleCapture(["record-model", "persona-model", "workflow-model", "person-model"], {
    "workflow-agent": { model: "workflow-model", effort: "medium" },
    explorer: { model: "persona-model", effort: "high", provider_options: providerOptions },
  })
  const personas = new Map([["build", { roles: ["explorer"] }]])
  const locals: readonly RoleSettings[] = [{}, { explorer: { model: "person-model", effort: "medium" } }]
  for (const local of locals) {
    const roles = await resolveSessionRoles({ defaults: {}, overrides: local }, capture, "/scratch", ["explorer"], { defaults, overrides: {} }, personas)
    const selected = resolveWorkflowAgentRole(agent, roles, "explorer")
    expect(selected).toMatchObject("explorer" in local ? { model: "person-model", effort: "medium" }
      : field === "model" ? { model: "record-model", effort: "high", providerOptions }
      : { model: "persona-model", effort: "low", providerOptions })
    const displayed = sessionServingSelection(await publishedRoles({ defaults, overrides: {} }, capture, { defaults: {}, overrides: local }) ?? undefined)
    expect(displayed).toMatchObject({ model: selected?.model, effort: selected?.effort })
  }
})

test.each([false, true])("preserves an authored model with an empty catalog, access pending=%s", async (pending) => {
  const bound = await bindWorkflowAgentModels({
    ...buildAgent({ model: "lost", effort: "low" }),
    userDataRoot: "/scratch", capture: roleCapture([], {}, pending), personas: new Map(),
  })
  // A saved model with no route binds as the agent's model, which waits for it; pending access binds nothing yet.
  expect(bound.models.pairs).toEqual(pending ? [] : [{ model: "lost", effort: "low", definitionIds: ["build"] }])
  if (pending) expect(bound.models.unavailable).toEqual([{ definitionId: "build", reason: "access-pending" }])
  expect(bound.roles).toEqual({ "brief.demo.build.at.build": { model: "lost", effort: "low" } })
})
