import { installedDefinitionBundles } from "../../../../src/orchestration/module-contract/module-catalog.js";
import { describe, expect, it } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createProjectDefinitionRegistry } from "../../../../src/workflows/definitions/definition-registry.js"
import type { SkillRegistryRevision } from "../../../../src/workflows/skills/skill-schema.js"
import type { AccumulatedContext } from "../../../../src/workflows/context-bundle/context.js"
import { resolveWorkflowAgents } from "../../../../src/workflows/definitions/agent-resolution.js"
import { createAttemptExecutor } from "../../../../src/workflows/vm/host/attempt-runner.js"
import { createMemoryStore, initialFacts, testHost } from "./host-test-support.js"
import { testDirectories, temporaryDirectories } from "../../../helpers/directories.js"
import { EVERY_CAPABILITY, UNWRITTEN_SCRATCH } from "../../../helpers/attempt-brief.js"
import { loadedWorkflow } from "../../../helpers/workflow-files.js"

const temporary = temporaryDirectories()

function skillProject() {
  const root = temporary("flywheel-skill-revision-pinning-test-")
  const skills = join(root, "skills")
  function install(id: string, body: string, dependencies: readonly string[] = []) {
    const dir = join(skills, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "SKILL.md"), `---\ndescription: Use for ${id}.\ndependencies: ${JSON.stringify(dependencies)}\n---\n${body}`)
  }
  install("alpha", "Alpha procedure.")
  const owner = createProjectDefinitionRegistry({
    ...testDirectories(root), bundles: installedDefinitionBundles(), skillRoots: [{ dir: skills, owned: true, reach: "global" }],
  })
  return { owner, install }
}

/** One step that composes the installed `alpha` package. The launch pins the
 *  revision the step composes, so a mid-run publication cannot reach it. */
const workflow = loadedWorkflow({
  id: "host-test",
  name: "Host test",
  phases: [{ phase: "work", brief: "Follow the alpha method.", name: "Work", dependencies: ["alpha"], writes: [] }],
})

const context: AccumulatedContext = { request: { original: "seeded", addenda: [] }, priorHandoff: null, reads: [], earlierRounds: [], artifacts: [], exclusions: [] }

function capturingAttemptExecutor(skills: SkillRegistryRevision) {
  const instructions: string[] = []
  const runner = createAttemptExecutor({
    unavailableToolReason: (term) => `${term} is off`,
    earlierCheckpoint: async () => null,
    resolvedAgents: resolveWorkflowAgents(workflow),
    context: { getContext: async () => context },
    skills,
    worker: async (_step, brief) => {
      const { task } = await brief(EVERY_CAPABILITY, UNWRITTEN_SCRATCH)
      instructions.push(task)
      return { output: "completed", handoffContent: { summary: "done" }, durationMs: 1 }
    },
    recordInvocation: async () => {},
  })
  return { runner, instructions }
}

describe("workflow skill revision pinning", () => {
  it("runs an attempt against the revision the launch pinned, not one published mid-run", async () => {
    const { owner, install } = skillProject()
    const launchRevision = owner.skills()
    const store = createMemoryStore(initialFacts(workflow, launchRevision))
    const { runner, instructions } = capturingAttemptExecutor(launchRevision)

    install("alpha", "Alpha procedure, revised.")
    owner.reload()
    expect(owner.skills().revision).toBeGreaterThan(launchRevision.revision)

    const host = testHost(store, {
      workflow,
      skills: launchRevision,
      attemptRunner: runner,
    })
    const result = await host.run()
    await host.dispose()

    expect(result.kind).toBe("completed")
    expect(instructions[0]).toContain("Alpha procedure.")
    expect(instructions[0]).not.toContain("Alpha procedure, revised.")
  })

  it("starts no worker when resume changes the composed skill membership", async () => {
    const { owner, install } = skillProject()
    const store = createMemoryStore(initialFacts(workflow, owner.skills()))
    install("beta", "Beta procedure.")
    install("alpha", "Alpha procedure.", ["beta"])
    owner.reload()

    let workers = 0
    const host = testHost(store, {
      startMode: "operator_resume",
      workflow,
      skills: owner.skills(),
      attemptRunner: { run: async () => { workers += 1; throw new Error("unexpected worker") } },
    })
    const result = await host.run()
    await host.dispose()

    expect(result.kind).toBe("failed")
    expect(result.kind === "failed" && result.failure.kind).toBe("definition_drift")
    expect(store.events.some(({ type }) => type === "definition.drift_rejected")).toBe(true)
    expect(workers).toBe(0)
  })
})
