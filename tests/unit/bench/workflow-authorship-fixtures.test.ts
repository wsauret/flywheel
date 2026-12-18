import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { basename, dirname, resolve } from "node:path"
import { applyPatch, parsePatch } from "diff"
import { Schema } from "effect"
import * as yaml from "js-yaml"
import { loadWorkflowFile } from "../../../src/workflows/vm/admission/workflow-file.js"
import { resolveWorkflowAgents } from "../../../src/workflows/definitions/agent-resolution.js"
import { verifyAuthoredWorkflow } from "../../../src/workflows/vm/compile/verify.js"
import { allPhases } from "../../../src/workflows/schema/workflow-schema.js"
import { repoDefinitions } from "../../helpers/project-definitions.js"

const root = resolve(import.meta.dir, "../../..")
const fixtures = resolve(root, "bench/chat-ab/workflow-authorship")
const retained = resolve(root, "tests/fixtures/retired-workflows/retained-project")
const read = (path: string): string => readFileSync(path, "utf8")

// A patched workflow tool is imported under its own query, so each arm builds
// the tool that the benchmark runs; an applied patch can still name what the
// patched source does not define.
const WORKFLOW_TOOL = "src/orchestration/agent-runtime/tools/definitions/workflow.ts"
const patchedWorkflowTools = new Map<string, string>()
Bun.plugin({
  name: "patched-workflow-tool",
  setup(build) {
    build.onLoad({ filter: /workflow\.ts\?bench-arm=/ }, ({ path }) => {
      const contents = patchedWorkflowTools.get(path.slice(path.indexOf("?bench-arm=") + "?bench-arm=".length))
      if (contents === undefined) throw new Error(`No patched workflow tool for ${path}`)
      return { contents, loader: "ts" }
    })
  },
})

type Replacement = { from: string; to: string }
type BriefEntry = { workflow: string; phase: string; source: string; replacements: Replacement[]; appendSources: string[] }
type Ledger = { briefs: BriefEntry[]; entries: { original: string; replacement: string; reason: string }[] }
const ledger: Ledger = JSON.parse(read(resolve(fixtures, "ledger.json")))
const RetainedCatalog = Schema.Struct({ name: Schema.String, description: Schema.String, use_when: Schema.String })

function body(path: string): string {
  const text = read(path)
  const end = text.indexOf("\n---\n", 4)
  if (!text.startsWith("---\n") || end < 0) throw new Error(`Missing frontmatter: ${path}`)
  return text.slice(end + 5)
}

const catalog = ["implement", "qa", "debug"].map(id => ({
  id,
  original: Schema.decodeUnknownSync(RetainedCatalog)(yaml.load(read(resolve(retained, "workflows", `${id}.yaml`)))),
}))

describe("frozen workflow authorship benchmark arms", () => {
  for (const { id, original } of catalog) {
    it(`verifies the self-contained ${id} workflow and its retained brief bytes`, () => {
      const file = resolve(fixtures, "handcrafted", `${id}.workflow.yaml`)
      const text = read(file)
      const { skills } = repoDefinitions().captureRevision()
      const loaded = loadWorkflowFile({
        file,
        content: text,
        location: { root: { kind: "directory", dir: dirname(file) }, path: basename(file) },
        provenance: { layer: "session", filePath: file },
        skills,
      })
      if (!loaded.ok) throw new Error(JSON.stringify(loaded.diagnostics))
      const { workflow } = loaded
      expect(workflow.name).toBe(original.name)
      expect(workflow.description).toBe(original.description)
      const useWhen = text.split("\n").filter((line) => line.startsWith("# ")).map((line) => line.slice(2)).join("\n")
      expect(useWhen).toBe(original.use_when.trimEnd())
      expect(workflow.retiredStepGrammar).toBeUndefined()
      const report = verifyAuthoredWorkflow(workflow, resolveWorkflowAgents(workflow), { skills })
      expect(report.result).not.toBe("invalid")
      expect(report.findings).toContainEqual(expect.objectContaining({ name: "terminal_reachable", target: "completed" }))

      const phases = allPhases(workflow)
      const briefs = ledger.briefs.filter(entry => entry.workflow === id)
      expect(briefs.map(entry => entry.phase).sort()).toEqual(phases.filter(({ phase }) => phase.brief !== undefined).map(({ phase }) => phase.phase).sort())
      for (const entry of briefs) {
        let expected = body(resolve(retained, entry.source))
        for (const replacement of entry.replacements) {
          expect(expected.split(replacement.from).length, `${entry.source}: replacement must be unique`).toBe(2)
          expected = expected.replace(replacement.from, replacement.to)
        }
        for (const source of entry.appendSources) expected += `\n${body(resolve(retained, source))}`
        const phase = phases.find(({ phase: candidate }) => candidate.phase === entry.phase)?.phase
        expect(phase?.brief, `${id}.${entry.phase}`).toBe(expected)
      }
    })
  }

  it("maps the replacement ledger to known workflows and renders its entries", () => {
    const ids = catalog.map(({ id }) => id)
    for (const id of new Set(ledger.briefs.map(entry => entry.workflow))) expect(ids).toContain(id)
    const entries = ledger.entries.map((entry, index) => `## ${index + 1}\n\nOriginal: ${entry.original}\n\nReplacement: ${entry.replacement}\n\nReason: ${entry.reason}\n`).join("\n")
    expect(read(resolve(fixtures, "LEDGER.md"))).toBe(`# Frozen workflow replacement ledger\n\nThe machine-readable ledger.json owns these replacements. The fixture drift test checks this rendering and every inline brief.\n\n${entries}`)
  })

  for (const name of ["handcrafted", "handcrafted-forced", "authored-forced", "root-workflow-only", "no-learning-review"]) {
    it(`applies ${name} without source drift`, async () => {
      const patch = read(resolve(fixtures, "patches", `${name}.patch`))
      const files = parsePatch(patch)
      const sourcePaths = name === "root-workflow-only"
        ? ["src/orchestration/agent-runtime/tools/dispatch/tool-exposure-planner.ts"]
        : name === "no-learning-review"
          ? ["src/orchestration/modules/learning/config.ts"]
          : ["src/orchestration/modules/workflows/orchestration.ts", "src/orchestration/agent-runtime/tools/definitions/workflow.ts"].slice(0, name === "authored-forced" ? 1 : 2)
      expect(files.map((file) => file.oldFileName).sort()).toEqual(sourcePaths.map((path) => `a/${path}`).sort())
      for (const sourcePath of sourcePaths) {
        const source = read(resolve(root, sourcePath))
        const file = files.find((candidate) => candidate.oldFileName === `a/${sourcePath}`)
        if (!file) continue
        expect(file.newFileName).toBe(`b/${sourcePath}`)
        for (const hunk of file.hunks) {
          const expected = hunk.lines.filter((line) => line.startsWith(" ") || line.startsWith("-")).map((line) => line.slice(1))
          expect(source.split("\n").slice(hunk.oldStart - 1, hunk.oldStart - 1 + hunk.oldLines)).toEqual(expected)
        }
        const patched = applyPatch(source, file)
        if (typeof patched !== "string") throw new Error(`Cannot apply ${name} to ${sourcePath}`)
        if (sourcePath === WORKFLOW_TOOL) {
          patchedWorkflowTools.set(name, patched)
          const { createWorkflowTool }: typeof import("../../../src/orchestration/agent-runtime/tools/definitions/workflow.js") = await import(`${resolve(root, WORKFLOW_TOOL)}?bench-arm=${name}`)
          const unused = async (): Promise<never> => { throw new Error("the description check launches no workflow") }
          const deps: Parameters<typeof createWorkflowTool>[0] = {
            startWorkflow: unused, resolveLaunchTarget: unused, onRenderEvent: () => {}, mode: "on", askUserAvailable: true,
            authority: { toolActions: new Set(), personas: new Set(), unavailable: new Map() }, sessionDir: "/session", executionCwd: "/project", capabilities: () => true, unattendedChat: false,
          }
          const { description } = createWorkflowTool(deps)
          expect(description).toContain("Choose a predefined workflow")
          expect(description).toContain("Before you write a workflow file, load the `workflow-authoring` skill.")
        }
        if (sourcePath === "src/orchestration/modules/workflows/orchestration.ts") {
          if (name.startsWith("handcrafted")) {
            for (const { original } of catalog) {
              expect(patched).toContain(original.description)
              expect(patched).toContain(original.use_when.trimEnd())
            }
          }
          // Both forced arms add one identical forcing sentence to the On reminder; otherwise every arm keeps HEAD's reminders.
          const reminders = "export const ORCHESTRATION_REMINDER"
          const forcing = name.endsWith("-forced") ? " You must launch a workflow for the task, even when the task looks small." : ""
          if (forcing) expect(patched.split(forcing)).toHaveLength(2)
          expect(patched.slice(patched.indexOf(reminders)).replace(forcing, "")).toBe(source.slice(source.indexOf(reminders)))
        }
      }
    })
  }
})
