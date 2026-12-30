import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import * as yaml from "js-yaml"
import { readFileSync, realpathSync } from "node:fs"
import { renderCapabilityText } from "../../../src/infra/definitions/capability-text.js"
import type { UnknownRecord } from "../../../src/infra/guards/record.js"
import { join } from "node:path"
import { WORKFLOW_FILE_MAX_BYTES } from "../../../src/infra/parsing/yaml/workflow-yaml.js"
import { readPathWorkflow } from "../../../src/orchestration/workflow-host/lifecycle/path-workflow.js"
import { acceptAgentOutput } from "../../../src/workflows/output-contract/accept.js"
import { decodeWorkflowInput } from "../../../src/workflows/output-contract/compile.js"
import { envelopeKeys } from "../../../src/workflows/output-contract/grammar.js"
import { workflowCompletionContent } from "../../../src/workflows/vm/recovery/workflow-completion.js"
import { REGISTERED_REDUCERS } from "../../../src/workflows/reducers/registry.js"
import { offeredSkillResources, readSkillResource } from "../../../src/workflows/skills/skill-context.js"
import { resolveWorkflowAgents } from "../../../src/workflows/definitions/agent-resolution.js"
import { authoredGuardrailLimits, compileWorkflowControl } from "../../../src/workflows/vm/compile/compile.js"
import { decodeWorkflowFile } from "../../../src/workflows/vm/admission/workflow-file.js"
import {
  MAX_ATTEMPTS_CEILING, WorkflowFileSchema, agentRecords,
  type AgentRecordKeys, type RepeatLoop,
} from "../../../src/workflows/schema/workflow-schema.js"
import { temporaryDirectories } from "../../helpers/directories.js"
import { repoDefinitions } from "../../helpers/project-definitions.js"
import { loadWorkflowFiles, stagedWorkflowContent } from "../../helpers/workflow-files.js"
import { bodyFor, bundled } from "./_bundled-skills.js"

const temporary = temporaryDirectories()
const SKILL_DIR = join(import.meta.dir, "..", "..", "..", "src", "orchestration", "modules", "workflows", "definitions", "skills", "workflow-authoring")
// The body as an agent that holds every capability reads it.
const read = (path: string): string => renderCapabilityText(readFileSync(join(SKILL_DIR, path), "utf8"), () => true)

function loadExample(name: string, content?: string) {
  const file = `examples/${name}.workflow.yaml`
  const { results, errors } = loadWorkflowFiles([{ file, location: { dir: SKILL_DIR, path: file }, content: content ?? read(file) }])
  const workflow = results.get(name)
  if (!workflow) throw new Error(JSON.stringify(errors))
  return workflow
}

const sourceDigest = new Bun.CryptoHasher("sha256").update("x => x").digest("hex")

/** The tool results of the submitting agent, which its quotes must occur in. */
const TOOL_RESULTS = [
  { toolUseId: "toolu_hash", toolName: "bash", text: sourceDigest },
  { toolUseId: "toolu_score", toolName: "bash", text: "scan: 0 hits / 5 requests" },
  { toolUseId: "toolu_read", toolName: "read", text: "11|storage.save(draft)\n12|editor.clear(draft)" },
  { toolUseId: "toolu_bash", toolName: "bash", text: "error: no device attached\n[exit code: 1]" },
]

function exampleOutput(workflow: ReturnType<typeof loadExample>, phase: string) {
  const brief = workflow.briefs.get(phase)
  if (!brief) throw new Error(`No ${phase} brief in ${workflow.id}`)
  return (submission: UnknownRecord) => acceptAgentOutput(brief.output, submission, {
    executionCwd: SKILL_DIR,
    canonicalPath: async (path) => realpathSync(path),
    pathExists: (path) => Bun.file(path).exists(),
    fileExists: (path) => Bun.file(path).exists(),
    readText: (path) => Bun.file(path).text(),
    readToolResults: async () => TOOL_RESULTS,
  })
}

/** The rows of the first table after `heading`, each as its trimmed cells. */
function tableRows(markdown: string, heading: string): string[][] {
  const lines = markdown.slice(markdown.indexOf(heading)).split("\n")
  const start = lines.findIndex((line) => line.startsWith("|"))
  const rows: string[][] = []
  for (let index = start + 2; lines[index]?.startsWith("|") === true; index++) {
    rows.push((lines[index] ?? "").split("|").slice(1, -1).map((cell) => cell.trim()))
  }
  return rows
}

const codeSpans = (cell: string | undefined): string[] => [...(cell ?? "").matchAll(/`([^`]+)`/gu)].map((match) => match[1] ?? "")

/** These tables fail type checking when the grammar gains a key. */
type FileElement = typeof WorkflowFileSchema.Type["phases"][number]
const ELEMENT_KEYS = {
  section: { section: true, phases: true },
  phase: { phase: true, if: true, over: true, label: true, votes: true, join: true, agents: true },
  repeat: { repeat: true, phases: true },
} as const satisfies { readonly [K in "phase" | "repeat" | "section"]: { readonly [Key in Exclude<keyof Extract<FileElement, { readonly [Kind in K]: unknown }>, keyof AgentRecordKeys>]: true } }
const RECORD_KEYS = {
  name: true, runs: true, brief: true, persona: true, output: true, dependencies: true, subagents: true, writes: true, reads: true, retry: true, max_llm_calls: true, needs_this_computer: true, model: true, effort: true,
} as const satisfies { readonly [Key in keyof Required<AgentRecordKeys>]: true }
const LOOP_KEYS = { while: true, max: true, stuck: true, each: true, reassess: true } as const satisfies { readonly [Key in keyof Required<Extract<RepeatLoop, { readonly while: string }>> | keyof Required<Extract<RepeatLoop, { readonly each: string }>>]: true }

describe("the workflow-authoring reference", () => {
  const grammar = read("SKILL.md")
  const buildReview = loadExample("build-review-loop")
  for (const [example, phase, field] of [
    ["adversarial-quorum", "reviews", "findings"],
    ["build-review-loop", "quality", "findings"],
    ["lens-review", "security", "findings"],
    ["loop-until-dry", "finds", "bugs"],
    ["review-changes", "reviews", "findings"],
    ["dedupe-before-verify", "finders", "bugs"],
  ] as const) {
    it(`accepts separate defects on one line and empty reports in ${example}`, async () => {
      const workflow = example === "build-review-loop" ? buildReview : loadExample(example)
      const submit = exampleOutput(workflow, phase)
      const findings = Array.from({ length: 21 }, (_, index) => ({
        path: "editor.ts", line: 12, claim: `Action ${index} loses edits.`,
        evidence: `actions.ts:${index + 1} clears the draft.`, scenario: `Run action ${index}.`,
        ...(example === "lens-review" ? { severity: "high" } : {}),
        ...(example === "build-review-loop" ? { severity: "P2" } : {}),
      }))
      for (const list of [[], findings]) {
        const report = { summary: "Save actions", [field]: list }
        expect(await submit(report)).toMatchObject({ ok: true, notes: [], payload: report })
      }
      if (example === "lens-review" || example === "build-review-loop") return
      const triage = exampleOutput(workflow, "triage")
      const cases = findings.map(finding => ({ source: "1", finding }))
      const group = { claim: "Lost edits", cases }
      for (const plan of [
        { summary: "No defects", groups: [], pending: [] },
        { summary: "Save actions", groups: [group], pending: [] },
        { summary: "Overflow", groups: [], pending: cases },
      ]) {
        expect(await triage(plan)).toMatchObject({ ok: true, notes: [], payload: plan })
      }
    })
  }
  // The judge of dedupe-before-verify reads a reproduction and may run no tool,
  // so it alone states its evidence as text.
  for (const [example, phase, positive, negative, quotes] of [
    ["review-changes", "checks", "confirmed", "refuted", true],
    ["build-review-loop", "checks", "confirmed", "refuted", true],
    ["dedupe-before-verify", "judge", "real", "not_real", false],
    ["loop-until-dry", "judge", "real", "not_real", true],
  ] as const) {
    it(`keeps inconclusive observations distinct from both decisions in ${example}`, async () => {
      const accept = exampleOutput(example === "build-review-loop" ? buildReview : loadExample(example), phase)
      const claim = { summary: "Check the save action.", expected: "Save retains the draft." }
      const evidenceOf = (line: string) => quotes ? [line] : line
      for (const [verdict, observed, line] of [
        [positive, "Draft lost.", "editor.clear(draft)"],
        [negative, "Draft retained.", "storage.save(draft)"],
        ["uncertain", "Editor unavailable. Open the saved draft on a device.", "error: no device attached"],
      ] as const) {
        const payload = { ...claim, verdict, observed }
        const evidence = quotes ? [{ quote: line, verified: true }] : line
        expect(await accept({ ...payload, evidence: evidenceOf(line) })).toMatchObject({ ok: true, notes: [], payload: { ...payload, evidence } })
      }
      const citationOnly = await accept({ ...claim, verdict: positive, evidence: evidenceOf("editor.clear(draft)") })
      expect(citationOnly).toMatchObject({ ok: false, problems: [{ path: "observed" }] })
      if (!quotes) return
      const decided = { ...claim, verdict: positive, observed: "Draft lost." }
      expect(await accept({ ...decided, evidence: [] })).toMatchObject({ ok: false, problems: [{ path: "evidence" }] })
      expect(await accept({ ...decided, evidence: ["editor.discard(draft)"] })).toMatchObject({ ok: false, problems: [{ path: "evidence.0" }] })
    })
  }

  it("accepts an empty Swarm search and bounds distinct tracks without requiring a follow-up check", async () => {
    const skill = bundled.get("workflow-authoring")
    if (!skill) throw new Error("Missing workflow-authoring")
    const path = "examples/swarm.workflow.yaml"
    const local = (term: string) => term !== "web" && term !== "subagent"
    expect(offeredSkillResources(skill, local).map(resource => resource.path)).toContain(path)
    const swarm = loadExample("swarm", readSkillResource(skill, path, 0, WORKFLOW_FILE_MAX_BYTES, local).content)
    if (!swarm.inputContract) throw new Error("Missing Swarm input contract")
    const input = { angles: [] }
    expect(decodeWorkflowInput(swarm.inputContract, input)).toMatchObject({ success: input })
    const plan = exampleOutput(swarm, "plan")
    const tracks = Array.from({ length: 30 }, (_, i) => ({ name: `case-${i}`, task: `Trace case ${i}.` }))
    for (const list of [[], tracks]) {
      expect(await plan({ summary: "Cases", tracks: list })).toMatchObject({ ok: true, payload: { tracks: list } })
    }
    for (const list of [[tracks[0], tracks[0]], [...tracks, { name: "extra", task: "One more case." }]]) {
      expect(await plan({ summary: "Cases", tracks: list })).toMatchObject({ ok: false, problems: [{ path: "tracks" }] })
    }
    const answer = { summary: "No conclusion.", gaps: ["No device available."] }
    for (const phase of ["synthesize", "revise"]) {
      const submit = exampleOutput(swarm, phase)
      const payload = phase === "synthesize" ? { ...answer, checks: [] } : answer
      expect(await submit(payload)).toMatchObject({ ok: true, payload })
      expect(await submit({ ...payload, gaps: undefined })).toMatchObject({ ok: false, problems: [{ path: "gaps" }] })
    }
  })

  it("offers Verification Swarm only for runnable, independent claims", () => {
    const skill = bundled.get("workflow-authoring")
    if (!skill) throw new Error("Missing workflow-authoring")
    const path = "examples/verify-claims.workflow.yaml"
    const local = ["web", "subagent"]
    for (const missing of ["", "workflow", "bash", "read", "list", "skill:verification"]) {
      const off = [...local, missing]
      const offered = offeredSkillResources(skill, term => !off.includes(term)).some(resource => resource.path === path)
      expect(offered).toBe(!missing)
      expect(bodyFor(skill, off).includes(path)).toBe(offered)
      expect(bodyFor(bundled.get("verification"), off).includes(path)).toBe(offered)
    }
    expect(bodyFor(bundled.get("verification"), ["skill:workflow-authoring"])).not.toContain(path)
    const resource = readSkillResource(skill, path, 0, WORKFLOW_FILE_MAX_BYTES, term => !local.includes(term))
    const workflow = loadExample("verify-claims", resource.content)
    if (!workflow.inputContract) throw new Error("Missing claims contract")
    const save = { id: "save", entry: "Save draft", expected: "Draft retained." }
    const claims = [save, { id: "cancel", entry: "Cancel edit", expected: "Draft unchanged." }]
    expect(decodeWorkflowInput(workflow.inputContract, { claims })).toMatchObject({ success: { claims } })
    for (const invalid of [[save], [save, save]]) {
      expect(decodeWorkflowInput(workflow.inputContract, { claims: invalid })._tag).toBe("Failure")
    }
  })

  it("requires a probe's own evidence for observations but permits an explicit gap", async () => {
    const swarm = loadExample("verify-claims")
    const submit = exampleOutput(swarm, "probe")
    const probe = (result: UnknownRecord) => submit({ summary: "Scan trace", result })
    const observed = { kind: "observed", replay: "Run five cold scans.", actual: "All missed." }
    const quote = "scan: 0 hits / 5 requests"
    expect(await probe({ ...observed, evidence: [quote] })).toMatchObject({
      ok: true, payload: { result: { ...observed, evidence: [{ quote, verified: true }] } },
    })
    expect(await probe({ ...observed, evidence: [] })).toMatchObject({ ok: false, problems: [{ path: "result.evidence" }] })
    expect(await probe({ ...observed, evidence: ["scan: 5 hits / 5 requests"] }))
      .toMatchObject({ ok: false, problems: [{ path: "result.evidence.0" }] })
    expect(await probe({ kind: "blocked", gap: "Attach a device and repeat the scan." })).toMatchObject({ ok: true })
    const evaluate = exampleOutput(swarm, "evaluate")
    const miss = { id: "cold", verdict: { kind: "contradicted", replay: observed.replay, actual: quote } }
    const gap = { id: "warm", verdict: { kind: "unresolved", gap: "No device.", next: "Run warm scans on device." } }
    const report = { summary: "Cold scans miss.", results: [miss, gap] }
    expect(await evaluate(report)).toMatchObject({ ok: true, payload: report })
    expect(await evaluate({ ...report, results: [miss, miss] })).toMatchObject({ ok: false, problems: [{ path: "results" }] })
    expect(await evaluate({ ...report, results: [miss, { ...gap, verdict: { ...gap.verdict, next: undefined } }] }))
      .toMatchObject({ ok: false, problems: [{ path: "results.1.verdict.next" }] })
  })

  it("offers a runnable comparison for local work only when the caller can launch it", () => {
    const skill = bundled.get("workflow-authoring")
    if (!skill) throw new Error("Missing workflow-authoring")
    const path = "examples/compare-experiments.workflow.yaml"
    const local = ["web", "subagent"]
    const available = (off: string[]) => {
      const has = (term: string) => !off.includes(term)
      const offered = offeredSkillResources(skill, has).some(resource => resource.path === path)
      expect(bodyFor(skill, off).includes(path)).toBe(offered)
      expect(bodyFor(bundled.get("design-by-experiment"), off).includes("`workflow-authoring`")).toBe(offered)
      return offered
    }
    expect(available(local)).toBe(true)
    for (const tool of ["workflow", "bash", "read", "list"]) expect(available([...local, tool])).toBe(false)
    const resource = readSkillResource(skill, path, 0, WORKFLOW_FILE_MAX_BYTES, term => !local.includes(term))
    expect(loadExample("compare-experiments", resource.content).id).toBe("compare-experiments")
  })

  it("schedules only requested builders before one comparison and requires source or a blocker", async () => {
    const sessionDir = realpathSync(temporary("flywheel-comparison-"))
    const revision = repoDefinitions().captureRevision()
    const staged = stagedWorkflowContent(sessionDir, read("examples/compare-experiments.workflow.yaml"))
    const loaded = await readPathWorkflow({ ...staged, sessionDir, revision })
    if (!loaded.ok) throw new Error(JSON.stringify(loaded))
    const { workflow } = loaded
    const builds = [{ name: "recency" }, { name: "frequency" }]
    const contenders = [{ name: "original", mechanism: "FIFO" }, ...builds.map(({ name }) => ({ name, mechanism: name }))]
    const input = { contenders, workload: "Hot and scan.", criteria: "More hits.", constraints: "Offline." }
    const agents = resolveWorkflowAgents(workflow)
    if (!workflow.inputContract) throw new Error("Missing comparison input")
    for (const launch of [input, { ...input, builds }]) {
      const decoded = decodeWorkflowInput(workflow.inputContract, launch)
      if (decoded._tag === "Failure") throw new Error(JSON.stringify(decoded.failure))
      const control = compileWorkflowControl(workflow, agents, revision, authoredGuardrailLimits(workflow), decoded.success)
      const attempts = control.graph.nodes.flatMap(node => node.kind === "agent" ? [node.definitionId] : [])
      expect(attempts).toEqual("builds" in launch ? ["build", "build", "trials", "evaluate"] : ["trials", "evaluate"])
    }
    const submit = exampleOutput(workflow, "build")
    const ready = { status: "ready", source: "x => x", digest: sourceDigest }
    for (const artifact of [ready, { status: "blocked", reason: "Base changed." }]) {
      const payload = { summary: "Recency", artifact, deviations: [] }
      const accepted = artifact.status === "ready" ? { ...artifact, digest: { verified: true } } : artifact
      expect(await submit(payload)).toMatchObject({ ok: true, payload: { artifact: accepted } })
    }
    expect(await submit({ summary: "Recency", artifact: { ...ready, source: undefined }, deviations: [] }))
      .toMatchObject({ ok: false, problems: [{ path: "artifact.source" }] })
  })

  it("keeps measured zeros distinct from unscored cases in a comparison", async () => {
    const comparison = loadExample("compare-experiments")
    const accept = exampleOutput(comparison, "trials")
    const trial = (...results: UnknownRecord[]) => accept({ summary: "Replay", results })
    const attempt = { name: "baseline", protocol: "Replay traces with score.js", prediction: "Scans miss.", deviations: [] }
    const hits = { name: "hits", value: 0, unit: "hits" }
    const measures = [{ ...hits, denominator: null }, { name: "hit rate", value: 0, unit: "%", denominator: 5 }]
    const scan = { case: "scan", result: "All misses.", measures, evidence: ["scan: 0 hits / 5 requests"] }
    const partial = { ...attempt, observations: [scan], missing: ["hot: no trace"] }
    const blocked = { ...attempt, name: "recency", protocol: "Not run.", observations: [], missing: ["Excluded by project constraints."] }
    expect(await trial(partial, blocked)).toMatchObject({
      ok: true, notes: [], payload: { results: [{ name: "baseline", observations: [{ measures, evidence: [{ verified: true }] }] }, blocked] },
    })
    expect(await trial(blocked)).toMatchObject({ ok: true })
    for (const results of [[], [partial, partial]]) {
      expect(await trial(...results)).toMatchObject({ ok: false, problems: [{ path: "results" }] })
    }
    expect(await trial({ ...partial, observations: [{ ...scan, evidence: [] }] }))
      .toMatchObject({ ok: false, problems: [{ path: "results.0.observations.0.evidence" }] })
    expect(await trial({ ...partial, observations: [{ ...scan, measures: [hits] }] }))
      .toMatchObject({ ok: false, problems: [{ path: "results.0.observations.0.measures.0.denominator" }] })
    const decision = {
      summary: "Incomplete.", verdict: "inconclusive", comparison: "No hot trace.", gaps: partial.missing,
      scorecard: "| Trace | Hits |\n| --- | --- |\n| scan | 0/5 |\n| hot | missing |",
      recommendation: "Defer.", reversal: "A gain on hot without a scan regression.", followup: ["Restore hot and replay both."],
    }
    expect(await exampleOutput(comparison, "evaluate")(decision)).toMatchObject({ ok: true, notes: [], payload: decision })
  })

  it("carries gaps through repair even when the verifier has no further edits to request", async () => {
    const verify = exampleOutput(buildReview, "verify")
    expect([...agentRecords(buildReview).keys()]).toEqual(["build", "quality", "elegance", "triage", "checks", "fix", "verify"])
    const repair = exampleOutput(buildReview, "fix")
    const draft = { criteria: ["save: device check pending"], deviations: [], files: ["editor.ts"], worktrees: [] }
    const gap = { check: "save", expected: "The draft reopens.", observed: "No device.", evidence: "Reopen the draft on a device.", verdict: "uncertain" }
    const failure = { check: "cancel", expected: "Cancel retains edits.", observed: "The edit disappeared.", evidence: "editor.ts:12 clears the draft.", verdict: "failed" }
    const open = [{ group: "editor.ts", owns: ["editor.ts", "editor.test.ts"], repairs: ["cancel: retain the draft at editor.ts:12"] }]
    const mixed = await verify({ ...draft, summary: "Cancel loses data.", open, results: [failure, gap] })
    expect(mixed).toMatchObject({ ok: true, notes: [], payload: { open, results: [failure, gap] } })
    expect(await verify({ ...draft, summary: "Cancel loses data.", open: [...open, ...open], results: [failure, gap] }))
      .toMatchObject({ ok: false, problems: [{ path: "open" }] })
    const unresolved = ["save: no device. Reopen the draft on a device."]
    const fixed = await repair({ summary: "Fixed cancel.", files: ["editor.ts"], deviations: [], resolved: ["Retain edits on cancel."], unresolved, worktrees: [] })
    expect(fixed).toMatchObject({ ok: true, notes: [], payload: { files: ["editor.ts"], unresolved } })
    const pass = { ...failure, observed: "The edit remained.", evidence: "The reopened draft contains the edit.", verdict: "verified" }
    expect(await verify({ ...draft, summary: "Cancel retains edits. Save is unverified.", open: [], results: [pass, gap] }))
      .toMatchObject({ ok: true, notes: [], payload: { open: [], results: [pass, gap] } })
    expect(await verify({ ...draft, summary: "All checks passed.", open: [], results: [] }))
      .toMatchObject({ ok: false, problems: [{ path: "results" }] })
  })

  it("routes brief authors to conditional resources without expanding them into every prompt", () => {
    for (const name of ["implement", "spec", "review"]) {
      expect(grammar).toContain(`references/${name}-briefs.md`)
      expect(grammar).not.toContain(`{{ref:${name}-briefs}}`)
    }
  })

  it("lists every shipped element kind with exactly its keys, and lists the plan element as gated", () => {
    const rows = tableRows(grammar, "### Element keys")
    const shipped = rows.filter(([, status]) => status === "shipped")
    const gated = rows.filter(([, status]) => status !== "shipped")
    expect(Object.fromEntries(shipped.map(([element, , keys]) => [codeSpans(element)[0], codeSpans(keys).sort()])))
      .toEqual(Object.fromEntries(Object.entries(ELEMENT_KEYS).map(([kind, keys]) => [kind, Object.keys(keys).sort()])))
    expect(gated.map(([element, status]) => [codeSpans(element)[0], status])).toEqual([["plan", "gated by Gate A"]])
    const planned = decodeWorkflowFile({ file: "plan.workflow.yaml", content: "id: planned\nname: Planned\nphases:\n  - plan: next\n" })
    expect(planned.ok).toBe(false)
  })

  // The cloud-agents module explains `needs_this_computer`, and only while the project's agents run on cloud machines
  // (PI-CLOUD-005). A loaded skill stays in the conversation, so it could not take the key back.
  it("lists every record key but the one that only cloud machines give a meaning, and every repeat key", () => {
    expect(tableRows(grammar, "### Record keys").flatMap(([key]) => codeSpans(key)).filter((key) => key !== "output.submit").sort()).toEqual(Object.keys(RECORD_KEYS).filter((key) => key !== "needs_this_computer").sort())
    expect(tableRows(grammar, "### Repeats").flatMap(([key]) => codeSpans(key)).map((key) => key.replace(/^repeat\./u, "")).sort()).toEqual(Object.keys(LOOP_KEYS).sort())
  })

  it("lists every registered reducer with exactly its parameters, and the body names each one", () => {
    const rows = tableRows(read("references/reducers.md"), "| Reducer |")
    const parameters = (cell: string | undefined) => (cell === "none" ? [] : (cell ?? "").split(",").map((part) => ({ name: codeSpans(part)[0], optional: part.includes("(optional)") })))
    expect(rows.map(([reducer, cell]) => ({ reducer: codeSpans(reducer)[0], parameters: parameters(cell) })))
      .toEqual(REGISTERED_REDUCERS.map(({ id, version, parameters: declared }) => ({ reducer: `${id}@${version}`, parameters: declared.map(({ name, optional }) => ({ name, optional })) })))
    for (const { id } of REGISTERED_REDUCERS) expect(grammar).toContain(`\`${id}\``)
  })

  it("accepts command words, underscores and leading digits locally but rejects underscores in workflow ids", async () => {
    const revision = repoDefinitions().captureRevision()
    const sessionDir = realpathSync(temporary("flywheel-local-names-"))
    const load = async (content: string) => {
      const result = await readPathWorkflow({ ...stagedWorkflowContent(sessionDir, content), sessionDir, revision })
      if (!result.ok) throw new Error(JSON.stringify(result))
      return result
    }
    const names = ["help", "work_one", "1work"]
    const document = {
      id: "local-names",
      name: "Local names",
      input: { fields: { items: { type: "list", max: 1, of: { type: "string" } } } },
      phases: names.map((phase) => ({ phase, over: "input.items", name: "Work", brief: "Work." })),
    }
    const loaded = await load(yaml.dump(document))
    expect([...agentRecords(loaded.workflow).keys()]).toEqual(names)
    expect<unknown>(loaded.workflow.phases).toEqual(document.phases)
    await expect(load(yaml.dump({ ...document, id: "work_one" }))).rejects.toThrow("dot-free lowercase slug")
  })

  it("lists the envelope keys that a field cannot take", () => {
    for (const key of envelopeKeys) expect(grammar).toContain(`\`${key}\``)
  })

  it("shows each pattern of section 3 as a phases list that decodes", () => {
    const patterns = tableRows(grammar, "## 3. One workflow, one shape")
    expect(patterns.length).toBeGreaterThan(0)
    for (const [pattern, skeleton] of patterns) {
      const phases = codeSpans(skeleton).map((entry) => yaml.load(entry.replace(/^- /u, "")))
      if (pattern?.startsWith("Review:")) {
        expect(phases).toMatchObject([
          { section: "review", phases: [{ phase: "review" }, { phase: "triage" }, { phase: "checks" }] },
          { phase: "report" },
        ])
      }
      const document = { id: "pattern", name: "Pattern", phases }
      expect({ pattern, decodes: Schema.decodeUnknownResult(WorkflowFileSchema, { onExcessProperty: "error" })(document)._tag }).toEqual({ pattern, decodes: "Success" })
    }
  })

  it("states each limit as the code enforces it", () => {
    const limits = new Map(tableRows(grammar, "## 9. Limits, in numbers").map(([limit, value]) => [limit, value]))
    const decodes = (document: unknown): boolean => Schema.decodeUnknownResult(WorkflowFileSchema)(document)._tag === "Success"
    const withEntry = <Entry,>(entry: Entry) => ({ id: "limits", name: "Limits", phases: [entry] })
    const range = <Entry,>(label: string, entry: (iterations: number) => Entry) => {
      const [low, high] = (limits.get(label) ?? "").split(" to ").map(Number)
      if (low === undefined || high === undefined) throw new Error(`no range for ${label}`)
      return [decodes(withEntry(entry(low - 1))), decodes(withEntry(entry(low))), decodes(withEntry(entry(high))), decodes(withEntry(entry(high + 1)))]
    }
    expect(limits.get("Worst case ceiling")).toBe(String(MAX_ATTEMPTS_CEILING))
    expect(range("`repeat` `max`", (rounds) => ({ repeat: { while: "work.next", max: rounds }, phases: [{ phase: "work", brief: "Work." }] }))).toEqual([false, true, true, false])
    expect(range("`retry` `max`", (attempts) => ({ phase: "work", brief: "Work.", retry: { max: attempts } }))).toEqual([false, true, true, false])
    expect(limits.get("Workflow file size")).toBe(`${WORKFLOW_FILE_MAX_BYTES} bytes`)
    // A result larger than any limit is left out, and the message names the limit that it enforced.
    const overfull = workflowCompletionContent({
      status: "completed", label: "Limits", sessionId: "session", tree: { nodes: [] }, failedAgents: [], resumable: false,
      results: [{ label: "large", status: "completed", content: { summary: "x".repeat(1 << 20) } }],
    })
    expect(limits.get("Agent results in your completion message")).toBe(`${/did not fit the (\d+)-byte limit/u.exec(overfull)?.[1]} bytes`)
  })
})
