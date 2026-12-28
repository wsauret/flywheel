import { afterEach, describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { readdirSync, readFileSync, realpathSync } from "node:fs"
import { renderCapabilityText } from "../../../src/infra/definitions/capability-text.js"
import { join } from "node:path"
import { ToolActionSchema } from "../../../src/infra/definitions/workflow/workflow-types.js"
import {
  describeDefinitionRefusal,
  loadPathWorkflow,
  type PathWorkflowLaunch,
} from "../../../src/orchestration/workflow-host/lifecycle/path-workflow.js"
import { decodeWorkflowInput, type WorkflowInputValue } from "../../../src/workflows/output-contract/compile.js"
import type { AccumulatedContext } from "../../../src/workflows/context-bundle/context.js"
import { createAttemptExecutor, type AttemptExecutorDeps } from "../../../src/workflows/vm/host/attempt-runner.js"
import { readWorkflowCompletionEvidence, workflowCompletionContent } from "../../../src/workflows/vm/recovery/workflow-completion.js"
import { runDefinition } from "../../../src/orchestration/workflow-host/lifecycle/definition-source.js"
import { asAsyncEventReadSurface } from "../../../src/infra/substrate/store/event-store-types.js"
import { resolveWorkflowAgents } from "../../../src/workflows/definitions/agent-resolution.js"
import { authoredGuardrailLimits, compileWorkflowControl } from "../../../src/workflows/vm/compile/compile.js"
import { SAMPLED_LAUNCH, sampleItems } from "../../../src/workflows/vm/graph/list-expansion.js"
import type { ListNode } from "../../../src/workflows/control-facts/graph-types.js"
import type { AttemptExecutionInput } from "../../../src/workflows/vm/control/commands.js"
import { nodeOutput } from "../../../src/workflows/vm/graph/node-outputs.js"
import { worstCaseAttempts } from "../../../src/workflows/vm/graph/structural-admission.js"
import type { WorkflowVmHostDeps } from "../../../src/workflows/vm/host/host-types.js"
import { FieldMapSchema, type Field, type FieldMap } from "../../../src/workflows/output-contract/grammar.js"
import {
  MAX_ATTEMPTS_CEILING,
  WORKFLOW_INPUT_SOURCE_ID,
  agentRecords,
  allPhases,
  namedAgents,
  streams,
  type WorkflowDefinition,
} from "../../../src/workflows/schema/workflow-schema.js"
import { temporaryDirectories } from "../../helpers/directories.js"
import { repoDefinitions } from "../../helpers/project-definitions.js"
import { stagedWorkflowContent } from "../../helpers/workflow-files.js"
import { mapHost, SqliteVmDriver } from "../../unit/workflows/vm/_sqlite-vm-driver.js"

const temporary = temporaryDirectories()
const revision = repoDefinitions().captureRevision()
const SKILL_DIR = join(import.meta.dir, "..", "..", "..", "src", "orchestration", "modules", "workflows", "definitions", "skills", "workflow-authoring")
const EXAMPLES_DIR = join(SKILL_DIR, "examples")
/** A file of the skill as an agent with every capability reads it: its capability markers rendered. */
const read = (path: string): string => renderCapabilityText(readFileSync(join(SKILL_DIR, path), "utf8"), () => true)

/** A chat that holds every tool but `subagent` and can dispatch every
 *  installed persona, as most chats can. Every agent gets the same tools, so
 *  each example launches here. */
const CHAT_AUTHORITY = { toolActions: new Set(ToolActionSchema.literals.filter((action) => action !== "task_subagent")), personas: new Set(revision.personas.keys()), unavailable: new Map<string, string>() }

/** Launch one file through the path pipeline, as an agent's file launches. */
async function launch(name: string, content: string): Promise<PathWorkflowLaunch> {
  const sessionDir = realpathSync(temporary("flywheel-workflow-authoring-"))
  const launched = await loadPathWorkflow({ ...stagedWorkflowContent(sessionDir, content), sessionDir, revision, authority: CHAT_AUTHORITY })
  if (!launched.ok) throw new Error(`${name} was refused: ${Object.values(describeDefinitionRefusal("", launched)).flat().join("\n")}`)
  return launched
}

const exampleLaunches = new Map<string, Promise<PathWorkflowLaunch>>()

/** Launch one example file once for the whole file. A launch verifies the
 *  workflow, which takes most of a second for a loop, so each case that
 *  needs an example reuses its one launch. */
function launchExample(name: string): Promise<PathWorkflowLaunch> {
  const known = exampleLaunches.get(name)
  if (known !== undefined) return known
  const launched = launch(name, read(`examples/${name}`))
  exampleLaunches.set(name, launched)
  return launched
}

/** A launch input that fills each list that a phase reads to its declared
 *  `max`, so the compiled control counts the worst case of a real launch. A
 *  list without `max` gets the items of a sampled launch. */
function fullLaunchInput(workflow: WorkflowDefinition, limits: ReturnType<typeof authoredGuardrailLimits>): WorkflowInputValue {
  const agents = resolveWorkflowAgents(workflow)
  const sampled = compileWorkflowControl(workflow, agents, { skills: revision.skills, personas: revision.personas }, limits, SAMPLED_LAUNCH)
  const lists = sampled.graph.nodes.filter((node): node is ListNode => node.kind === "list" && node.source.nodeId === WORKFLOW_INPUT_SOURCE_ID)
  return Object.fromEntries(lists.map((list) => [list.source.field, sampleItems(list, list.width)]))
}

/** The code spans of one table cell. */
const codeSpans = (cell: string | undefined): string[] => [...(cell ?? "").matchAll(/`([^`]+)`/gu)].map((match) => match[1] ?? "")

const drivers: SqliteVmDriver[] = []
afterEach(() => {
  for (const driver of drivers.splice(0)) driver.close()
})

/** One value of a declared field. Each string names the agent record, the
 *  item, and the field, so a reader's context shows whose output reached
 *  it. A list key names only the record and the item index, so the agents
 *  of one phase over a list report the same keys, and a dedupe join keeps
 *  the first and drops the rest. */
type Synthetic = string | number | boolean | null | readonly Synthetic[] | { readonly [field: string]: Synthetic }

function syntheticValue(field: Field, marker: string, key?: string): Synthetic {
  switch (field.type) {
    case "string": return marker
    case "path": return marker
    // A handoff stores a quote as acceptance resolved it.
    case "quote": return { quote: marker, verified: true, toolUseId: "synthetic", toolName: "read" }
    case "number": return 1
    case "boolean": return true
    case "enum": return field.values?.[0] ?? null
    case "object": return syntheticFields(field.fields ?? {}, marker, key)
    case "list": return Array.from({ length: Math.min(field.max ?? 2, 2) }, (_, index) => field.of === undefined ? null : syntheticValue(field.of, `${marker}|${index}`, field.unique))
    default: throw new Error(`no synthetic value for a ${field.type} field`)
  }
}

function syntheticFields(fields: FieldMap, marker: string, key?: string): { readonly [field: string]: Synthetic } {
  const index = marker.split("|").at(-1)
  const step = marker.split("|")[0]
  return Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, name === key ? `${step}|${index}` : syntheticValue(field, `${marker}|${name}`)]))
}

/** The keyed fields of an inline contract: the `input` or a record's `output`. */
function contractFields(contract: WorkflowDefinition["input"]): FieldMap {
  return Schema.decodeUnknownSync(FieldMapSchema)(typeof contract === "object" ? contract.fields ?? {} : {})
}

/** Each field name that a field map declares, at any depth. */
function fieldNames(fields: FieldMap): string[] {
  return Object.entries(fields).flatMap(([name, field]) => [name, ...fieldNames(field.fields ?? {}), ...fieldNames(field.of?.fields ?? {})])
}

/** The declared output fields of one agent record. */
function recordFields(workflow: WorkflowDefinition, definitionId: string): FieldMap {
  const records = agentRecords(workflow)
  const keys = records.get(definitionId)?.keys
  return contractFields(keys?.runs === undefined ? keys?.output : records.get(keys.runs)?.keys.output)
}

/** A handoff that fills each declared output field of one agent record. */
function syntheticHandoff(workflow: WorkflowDefinition, definitionId: string, item: string) {
  return { summary: `${definitionId}|${item}|summary`, ...syntheticFields(recordFields(workflow, definitionId), `${definitionId}|${item}`) }
}

/** The context that the attempt runner reads for one attempt. The runner
 *  stops at that read, so no agent runs. */
async function attemptContext(
  store: AttemptExecutorDeps["context"],
  agents: AttemptExecutorDeps["resolvedAgents"],
  ...[input, host]: Parameters<WorkflowVmHostDeps["attemptRunner"]["run"]>
): Promise<AccumulatedContext> {
  let captured: AccumulatedContext | undefined
  await createAttemptExecutor({
    resolvedAgents: agents,
    context: {
      getContext: async (recipient) => {
        captured = await store.getContext(recipient)
        throw new Error("the test reads the context only")
      },
    },
    skills: revision.skills,
    worker: () => Promise.reject(new Error("no agent runs")),
    recordInvocation: () => Promise.resolve(),
    unavailableToolReason: () => "",
    earlierCheckpoint: () => Promise.resolve(null),
  }).run(input, host)
  if (captured === undefined) throw new Error(`the attempt runner read no context for ${input.definitionId}`)
  return captured
}

const EXAMPLES = readdirSync(EXAMPLES_DIR).filter((name) => name.endsWith(".workflow.yaml")).sort()
const SWARM = "swarm.workflow.yaml"
const COMPARE = "compare-experiments.workflow.yaml"
const COMPARISON_INPUT = {
  workload: "scan: ABCDE, hot: AAAAA. Empty two-slot cache for each.",
  contenders: [{ name: "baseline", mechanism: "FIFO" }, { name: "recency", mechanism: "LRU" }],
  baseline: "FIFO: scan 0/5, hot 4/5 hits.",
  scorer: "score.js",
  criteria: "Increase hits on hot without losing hits on scan.",
  constraints: "Offline.",
}
const BUILD_REVIEW = "build-review-loop.workflow.yaml"
const CHECKS = [
  { id: "src/editor.ts:12#1", group: "src/editor.ts", verdict: "confirmed" },
  { id: "src/editor.ts:24#1", group: "src/editor.ts", verdict: "confirmed" },
  { id: "src/sidebar.ts:8#1", group: "src/sidebar.ts", verdict: "confirmed" },
  { id: "src/editor.ts:29#1", group: "src/editor.ts", verdict: "refuted" },
  { id: "src/help.ts:8#1", group: "src/help.ts", verdict: "uncertain" },
  { id: "src/theme.ts:8#1", group: "src/theme.ts", verdict: "invalid" },
  { id: "src/toolbar.ts:8#1", group: "src/toolbar.ts", verdict: "failed" },
] as const
const FIRST_REPAIR_GROUPS = [
  { group: "src/editor.ts", members: ["src/editor.ts:12#1", "src/editor.ts:24#1"] },
  { group: "src/sidebar.ts", members: ["src/sidebar.ts:8#1"] },
]
const FOLLOW_UP = [
  { group: "src/editor.ts", owns: ["src/editor.ts", "tests/editor.test.ts"], repairs: ["save: retain the draft at src/editor.ts:12"] },
  { group: "src/sidebar.ts", owns: ["src/sidebar.ts"], repairs: ["sidebar: retain the selection at src/sidebar.ts:8"] },
]

const BUILD_REVIEW_INPUT = {
  base: "HEAD",
  design_path: "/scratch/unit.md",
  criteria: [{ id: "save", check: "Save retains the draft." }, { id: "sidebar", check: "The sidebar retains the selection." }],
  gates: ["bun run test tests/unit/editor.test.ts"],
}

describe("the workflow-authoring examples", () => {
  // Authors copy the skeleton of a conditional reference into their own file,
  // so a skeleton that the grammar no longer accepts teaches a refused launch.
  // A skeleton that shows only `phases` gets an id and a name to launch.
  it("launches the skeleton of each conditional reference", async () => {
    const references = readdirSync(join(SKILL_DIR, "references")).sort()
    const skeletons = references.flatMap((name) => [...read(`references/${name}`).matchAll(/```yaml\n([\s\S]*?)```/g)].map((match, index) => ({ name, index, text: match[1] ?? "" })))
    expect(skeletons.map(({ name }) => name)).toEqual(["implement-briefs.md", "review-briefs.md", "spec-briefs.md"])
    for (const { name, index, text } of skeletons) {
      const content = text.startsWith("id:") ? text : `id: skeleton-${index}\nname: Skeleton\n${text}`
      const launched = await launch(`${name.replace(".md", "")}-${index}.workflow.yaml`, content)
      expect(launched.verification.result).not.toBe("invalid")
    }
  }, 15_000)

  // Full state-machine exploration belongs to the integration lane.
  const LAUNCH_TIMEOUT_MS = 15_000
  it("locates the exploration warning at the phases when a staged workflow exceeds the state bound", async () => {
    const launched = await launch("wide-review.workflow.yaml", `id: wide-review
name: Wide review
phases:
  - phase: lenses
    agents: [a1, a2, a3, a4, a5, a6, a7, a8]
    brief: Review the change through your lens.
  - phase: report
    brief: Report the findings.
`)
    expect(launched.verification.result).toBe("partially_proved")
    expect(launched.warnings).toEqual([
      { file: "scratch/workflows/wide-review.workflow.yaml", keyPath: "phases", message: "bounded_graph_exploration: States beyond the 20000-state exploration bound were not proved." },
    ])
  }, LAUNCH_TIMEOUT_MS)

  // Authors copy the shipped examples, so an example that the launch must
  // repair or warn about teaches the repaired form.
  for (const name of EXAMPLES) {
    it(`launches ${name} as an agent's file with no warning that declares no attempt limit, and a full launch runs with its worst case`, async () => {
      const launched = await launchExample(name)
      const { workflow } = launched
      const limits = authoredGuardrailLimits(workflow)
      const control = compileWorkflowControl(workflow, resolveWorkflowAgents(workflow), { skills: revision.skills, personas: revision.personas }, limits, fullLaunchInput(workflow, limits))

      expect(launched.verification.result).not.toBe("invalid")
      expect(launched.warnings).toEqual([])
      expect(workflow.guardrails).toBeUndefined()
      expect(control.guardrails.maxAttempts).toBe(worstCaseAttempts(control))
      expect(control.guardrails.maxAttempts).toBeLessThanOrEqual(MAX_ATTEMPTS_CEILING)
    }, LAUNCH_TIMEOUT_MS)
  }

  // Each later brief names data that an earlier agent wrote. An agent reads
  // only what its context holds: the output of the phase before it; in a
  // stream, its item and the agent that it follows; and each output that it
  // names in `reads`. So the run must put that data in front of the agent
  // that names it, and a structural check cannot prove it. Each row names
  // the records whose output each reader must see, `dropped` marks a reader
  // that must also see what a dedupe join dropped, and `seen in round` one
  // that must see what a later round of a repeat dropped as seen.
  const SEES = {
    "adversarial-quorum.workflow.yaml": {},
    [BUILD_REVIEW]: { triage: ["quality", "elegance"], fix: ["build", "triage", "checks"], verify: ["build", "triage", "checks"], refix: ["verify"] },
    [COMPARE]: { evaluate: ["trials"] },
    "curated-variants.workflow.yaml": { compare: ["variants"] },
    "dedupe-before-verify.workflow.yaml": { report: ["finders", "judge", "dropped"] },
    "judge-panel.workflow.yaml": { judges: ["drafts"], synthesize: ["drafts", "judges"] },
    "lens-review.workflow.yaml": { merge: ["security", "perf", "elegance"] },
    "loop-until-dry.workflow.yaml": { report: ["finds", "judge", "seen in round"] },
    "map-loop.workflow.yaml": { plan: ["sweep"], report: ["sweep", "deepen", "test"] },
    "review-changes.workflow.yaml": { report: ["reviews", "checks"] },
    "scout-and-survey.workflow.yaml": { summarize: ["scout", "modules"] },
    [SWARM]: { plan: ["scouts"], synthesize: ["scouts", "plan", "workers"], revise: ["synthesize", "checks"] },
  } as const

  /** Run one example to completion with synthetic handoffs, and record the
   *  context of each attempt as the attempt runner builds it. */
  async function runExample(name: string, scenario: "mixed" | "empty" | "no-match" = "mixed") {
    const { workflow } = await launchExample(name)
    const agents = resolveWorkflowAgents(workflow)
    const vm = new SqliteVmDriver({
      workflow, skills: revision.skills,
      input: name === BUILD_REVIEW ? BUILD_REVIEW_INPUT : name === COMPARE ? COMPARISON_INPUT : fullLaunchInput(workflow, authoredGuardrailLimits(workflow)),
    })
    drivers.push(vm)
    await vm.initialize()
    const contexts = new Map<string, AccumulatedContext[]>()
    const items = new Map<string, AttemptExecutionInput["item"][]>()
    const answer: WorkflowVmHostDeps["attemptRunner"]["run"] = async (input, active) => {
      const { definitionId, attemptId, scope } = input
      const { conversationId } = active
      const context = await attemptContext(vm.workflowStores().contextStore, agents, input, active)
      contexts.set(definitionId, [...contexts.get(definitionId) ?? [], context])
      items.set(definitionId, [...items.get(definitionId) ?? [], input.item])
      const item = scope._tag === "item" ? scope.key : "phase"
      const handoff = syntheticHandoff(workflow, definitionId, item)
      const success = { kind: "success" as const, attemptId, conversationId, handoff, reassessment: null }
      if (name === SWARM && scenario === "empty" && definitionId === "synthesize") {
        return { ...success, handoff: { ...handoff, checks: [] } }
      }
      if (name !== BUILD_REVIEW) return success

      if (definitionId === "triage") {
        const checks = scenario === "empty" ? [] : CHECKS
        const causes = checks.map(({ id, group }) => ({
          id, group, cause: `Cause at ${id}`, evidence: `Read ${id}`, sites: [id.split("#")[0] ?? id],
          severity: "P2", scenario: "Reopen the saved view.", fix: `Retain state in ${group}.`,
        }))
        const units = [...new Set(checks.map(({ group }) => group))].map((group) => ({
          group, owns: group === "src/editor.ts" ? [group, "tests/editor.test.ts"] : [group],
        }))
        return { ...success, handoff: { ...handoff, causes, units } }
      }
      if (definitionId === "checks") {
        const check = CHECKS.find(({ id }) => id === item)
        if (check === undefined) throw new Error(`No check for ${item}`)
        if (check.verdict === "failed") return { kind: "fatal", attemptId, conversationId, reason: "Check agent failed." }
        if (check.verdict === "invalid") {
          const reason = "occurs in no completed tool result of the submitting agent's own conversation"
          return { ...success, handoff: { ...handoff, verdict: "confirmed", evidence: [{ quote: "a line that no tool printed", verified: false, reason }] }, issues: [{ path: "evidence.0", message: `quote ${reason}` }] }
        }
        const verdict = scenario === "no-match" && check.verdict === "confirmed" ? "refuted" : check.verdict
        return { ...success, handoff: { ...handoff, verdict } }
      }
      if (definitionId === "verify") {
        const firstRound = contexts.get("verify")?.length === 1
        const open = scenario === "mixed" && firstRound ? FOLLOW_UP : []
        const results = BUILD_REVIEW_INPUT.criteria.map(({ id, check }) => ({
          check: id, expected: check, observed: open.length > 0 ? "State was reset." : "State was retained.",
          evidence: `verify|phase|${id}|evidence`, verdict: open.length > 0 ? "failed" : "verified",
        }))
        return { ...success, handoff: { ...handoff, open, results } }
      }
      return success
    }
    // A failed check leaves its siblings and verification runnable, but the run still fails.
    const expected = name === BUILD_REVIEW && scenario !== "empty" ? "failed" : "completed"
    expect((await mapHost(vm, "launch", answer).run()).kind).toBe(expected)
    return { workflow, contexts, items, vm }
  }

  // A dedupe or quorum join compares its keys as exact strings. A key that an
  // agent phrases, such as a slug or an invented id, differs between agents
  // and rounds, so duplicates survive and a repeat over a join never runs
  // dry. So each key field states an exact format, and each placeholder of
  // that format names a field that the file declares: a fact, not words.
  it("keys each dedupe and quorum join on a field whose description states an exact format of declared fields", async () => {
    const keys: { example: string; key: string; placeholders: string[]; undeclared: string[] }[] = []
    for (const name of EXAMPLES) {
      const { workflow } = await launchExample(name)
      const outputs = new Map([...agentRecords(workflow).keys()].map((id) => [id, recordFields(workflow, id)]))
      const declared = new Set([...fieldNames(contractFields(workflow.input)), ...[...outputs.values()].flatMap(fieldNames)])
      const listItem = (fields: FieldMap | undefined, list: unknown) => fields?.[String(list)]?.of?.fields
      for (const { phase } of allPhases(workflow)) {
        const phaseJoin = phase.join
        const params = phaseJoin?.with ?? {}
        if (phaseJoin === undefined || !(phaseJoin.reducer === "dedupe" || (phaseJoin.reducer === "quorum" && params.group_by !== undefined))) continue
        // A dedupe keys the items of a list of the phase that it joins: its
        // own output, or its first named agent's. A quorum groups the item of
        // each agent: an item of the list that the head of its stream reads.
        const joined = phase.agents === undefined ? phase.phase : namedAgents(phase)[0]?.agent ?? ""
        const over = streams(workflow).find((stream) => stream.some(({ phase: id }) => id === phase.phase))?.[0]?.over ?? ""
        const [source = "", list] = over.split(".")
        if (phaseJoin.reducer === "quorum" && source !== WORKFLOW_INPUT_SOURCE_ID && !outputs.has(source)) throw new Error(`${name}: no item contract for the quorum source ${over}`)
        const [fields, key] = phaseJoin.reducer === "dedupe"
          ? [listItem(outputs.get(joined), params.items), String(params.by)]
          : [listItem(source === WORKFLOW_INPUT_SOURCE_ID ? contractFields(workflow.input) : outputs.get(source), list), String(params.group_by)]
        const placeholders = codeSpans(fields?.[key]?.description).flatMap((span) => [...span.matchAll(/<([^>]+)>/gu)].map((match) => match[1] ?? ""))
        keys.push({ example: name, key, placeholders, undeclared: placeholders.filter((placeholder) => !declared.has(placeholder)) })
      }
    }

    expect(keys.length).toBeGreaterThan(0)
    for (const { example, key, placeholders, undeclared } of keys) {
      expect({ example, key, statesFormat: placeholders.length > 0, undeclared }).toEqual({ example, key, statesFormat: true, undeclared: [] })
    }
  })

  it("ships and links every example with a reader contract", () => {
    expect(Object.keys(SEES)).toEqual(EXAMPLES)
    const skill = read("SKILL.md")
    for (const name of EXAMPLES) expect(skill).toContain(`examples/${name}`)
  })

  for (const [name, sees] of Object.entries(SEES)) {
    it(`puts the output that each agent of ${name} names in front of that agent, and each read output only in front of its reader`, async () => {
      const { workflow, contexts, items, vm } = await runExample(name)

      for (const [reader, sources] of Object.entries<readonly string[]>(sees)) {
        const seen = (contexts.get(reader) ?? []).map((context) => JSON.stringify(context))
        expect(seen.length).toBeGreaterThan(0)
        for (const context of seen) {
          for (const source of sources) {
            const marker = source === "dropped" ? "duplicate of" : source === "seen in round" ? source : `${source}|`
            expect({ reader, source, sees: context.includes(marker) }).toEqual({ reader, source, sees: true })
          }
          if (name === "review-changes.workflow.yaml" && reader === "report") {
            expect(context).toMatch(/reviews\|[^|]+\|findings\|0\|claim/u)
            expect(context).toContain("\"verdict\":\"confirmed\"")
          }
          // The dedupe join keeps only findings. A finding that it dropped at
          // a shared site, and the deviations that each reviewer classifies
          // in its summary, reach triage only in the whole reviewer handoffs.
          if (name === BUILD_REVIEW && reader === "triage") {
            for (const reviewer of ["quality", "elegance"]) expect(context).toContain(`"${reviewer}|phase|summary"`)
          }
        }
      }
      if (name === SWARM) {
        const unchecked = await runExample(SWARM, "empty")
        expect(unchecked.contexts.has("checks")).toBe(false)
        expect(unchecked.contexts.has("revise")).toBe(false)
        for (const [run, final] of [[vm, "revise"], [unchecked.vm, "synthesize"]] as const) {
          const evidence = await readWorkflowCompletionEvidence(asAsyncEventReadSurface(run.store), run.sessionId)
          const text = workflowCompletionContent({ ...evidence, status: "completed", label: workflow.name, sessionId: run.sessionId })
          expect(text.match(/\w+\|[^|\s]+\|summary/gu)).toEqual([`${final}|phase|summary`])
        }
      }
      if (name === COMPARE) {
        const contract = workflow.inputContract
        if (!contract) throw new Error("Missing comparison input contract")
        const { baseline, scorer, ...shared } = COMPARISON_INPUT
        const inline = { ...shared, workload: [shared.workload, baseline, scorer].join(" "), synthesis: "Check recency." }
        for (const input of [inline, COMPARISON_INPUT]) expect(decodeWorkflowInput(contract, input)).toMatchObject({ success: input })
        expect(decodeWorkflowInput(contract, { ...inline, contenders: inline.contenders.slice(0, 1) }))
          .toMatchObject({ failure: [expect.stringMatching(/^input\.contenders:/u)] })
        expect(contexts.get("trials")?.map((context) => context.request?.input)).toEqual([COMPARISON_INPUT])
        const evaluation = contexts.get("evaluate")?.[0]
        expect(evaluation?.request?.input).toEqual(COMPARISON_INPUT)
        expect(evaluation?.priorHandoff?.handoff).toMatchObject({ results: [{ name: "trials|0" }, { name: "trials|1" }] })
      }
      if (name === BUILD_REVIEW) {
        const verify = contexts.get("verify") ?? []
        expect(verify).toHaveLength(2)
        expect(items.get("fix")).toEqual(FIRST_REPAIR_GROUPS)
        expect(items.get("refix")).toEqual(FOLLOW_UP)
        for (const { reads } of verify) {
          const checks = reads.find(({ id }) => id === "checks")?.entry.handoff
          expect(checks).toMatchObject({
            groups: FIRST_REPAIR_GROUPS,
            items: CHECKS.map(({ id, verdict }) => ({
              key: id,
              ...(verdict === "failed" ? { disposition: "failed", handoff: null }
                : { handoff: { content: { verdict: verdict === "invalid" ? "confirmed" : verdict } } }),
            })).toSorted((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0),
            dropped: expect.arrayContaining([{ key: "src/theme.ts:8#1", reason: "handoff did not pass its contract" }]),
          })
        }
        for (const [round, repair] of ["fix", "refix"].entries()) {
          const prior = JSON.stringify(verify[round]?.priorHandoff)
          for (const { group } of FIRST_REPAIR_GROUPS) expect(prior).toContain(`"${repair}|${group}|summary"`)
        }
        expect(verify[1]?.artifacts).toMatchObject([{ id: "verification", value: { open: FOLLOW_UP } }])
        for (const { reads } of contexts.get("refix") ?? []) {
          expect(reads[0]?.entry.handoff).toMatchObject({ files: ["verify|phase|files|0", "verify|phase|files|1"], open: FOLLOW_UP })
        }
        const replay = vm.freshState()
        expect(replay.lifecycle).toBe("failed")
        const { committed } = replay.context
        const checks = committed.graph.nodes.find((node) => node.kind === "list" && node.reducer.id === "group")
        if (checks === undefined) throw new Error("The replay has no grouped check join")
        expect(nodeOutput(committed, checks)).toMatchObject({ groups: FIRST_REPAIR_GROUPS })
      }
      // Context is lean: each attempt receives exactly the outputs that its
      // record names, and an agent that names none, a sibling, or an item of
      // another phase receives none.
      const records = agentRecords(workflow)
      for (const [definitionId, received] of contexts) {
        for (const context of received) {
          expect({ definitionId, reads: context.reads.map(({ id }) => id) }).toEqual({ definitionId, reads: [...records.get(definitionId)?.keys.reads ?? []] })
        }
      }
    })
  }

  for (const buildReview of ["empty", "no-match"] as const) {
    it(`verifies the tree once without a repair when the checks are ${buildReview}`, async () => {
      const { contexts, items } = await runExample(BUILD_REVIEW, buildReview)
      expect(items.get("fix")).toBeUndefined()
      expect(items.get("refix")).toBeUndefined()
      expect(contexts.get("verify")).toHaveLength(1)
      const verify = contexts.get("verify")?.[0]
      expect(verify?.priorHandoff?.handoff).toEqual({ total: 0, completed: 0, failed: 0, items: [] })
      expect(verify?.reads.find(({ id }) => id === "checks")?.entry.handoff).toMatchObject({
        total: buildReview === "empty" ? 0 : CHECKS.length, groups: [],
      })
    })
  }

  it("resumes a paused reader with the context that it had before the pause", async () => {
    const { workflow } = await launchExample("judge-panel.workflow.yaml")
    const vm = new SqliteVmDriver({ workflow, skills: revision.skills, input: fullLaunchInput(workflow, authoredGuardrailLimits(workflow)) })
    drivers.push(vm)
    await vm.initialize()
    // Each host resolves the reader's agent from the definition that it runs:
    // the launch from the file, and the resume from the run's record.
    const answering = (definition: WorkflowDefinition, synthesize: AccumulatedContext[], pause: boolean): WorkflowVmHostDeps["attemptRunner"]["run"] => async (input, active) => {
      if (input.definitionId === "synthesize") {
        synthesize.push(await attemptContext(vm.workflowStores().contextStore, resolveWorkflowAgents(definition), input, active))
        if (pause) {
          // A person's Stop pauses the run while the reader runs.
          queueMicrotask(() => { void launched.abort("Runtime shutdown") })
          await new Promise<void>((resolve) => { active.signal.addEventListener("abort", () => resolve(), { once: true }) })
          throw active.signal.reason
        }
      }
      const item = input.scope._tag === "item" ? input.scope.key : "phase"
      return { kind: "success", attemptId: input.attemptId, conversationId: active.conversationId, handoff: syntheticHandoff(workflow, input.definitionId, item), reassessment: null }
    }
    const before: AccumulatedContext[] = []
    const launched = mapHost(vm, "launch", answering(workflow, before, true))
    expect((await launched.run()).kind).toBe("paused")

    const recorded = await runDefinition({ reader: asAsyncEventReadSurface(vm.store), sessionId: vm.sessionId, workflowDefinitionId: workflow.id })(vm.definitionRevision)
    if (!recorded.ok) throw new Error(recorded.reason)
    const after: AccumulatedContext[] = []
    expect((await mapHost(vm, "operator_resume", answering(recorded.workflow, after, false)).run()).kind).toBe("completed")

    expect(before[0]?.reads.map(({ id }) => id)).toEqual(["drafts"])
    expect(after.map(({ reads, priorHandoff }) => ({ reads, priorHandoff }))).toEqual(before.map(({ reads, priorHandoff }) => ({ reads, priorHandoff })))
  })

  it("is the definition that the skill body shows as its canonical file", async () => {
    const example = await launchExample("review-changes.workflow.yaml")
    const body = read("SKILL.md")
    const canonical = body.slice(body.indexOf("```yaml\n") + "```yaml\n".length, body.indexOf("\n```", body.indexOf("```yaml\n")))
    const prompt = await launch("prompt.workflow.yaml", canonical)

    expect(prompt.definitionSha256).toBe(example.definitionSha256)
    expect(prompt.warnings).toEqual([])
  })
})

