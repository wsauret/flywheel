import { ExperimentFactSchemas } from "./experiments/state/facts.js"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { InFlightWrite } from "../../infra/substrate/store/event-store-types.js"
import type { ToolDeclaration, ToolRegistration } from "../module-contract/module-seams.js"
import type { FirstPartyModule } from "../module-contract/module-catalog.js"
import { createExperimentChatObserver } from "./experiments/chat-observer.js"
import { executeExperimentCommand } from "./experiments/experiment-command.js"
import { createExperimentWorktree, locateExperimentWorktree, validateExperimentWorktree } from "./experiments/git/git-worktree.js"
import { experimentFilesAreCommitted } from "./experiments/charter.js"
import { measuredInExperiment } from "./experiments/measurement/measured-directory.js"
import { experimentStopRetirement, findExperimentInterruption, findPendingResult } from "./experiments/operation-owner.js"
import { createExperimentProjection } from "./experiments/state/projection.js"
import { renderExperimentSystemPromptFragment } from "./experiments/system-prompt-fragment.js"
import { experimentToolExecutionGate, experimentToolOmissions } from "./experiments/guards/tool-execution-gate.js"
import { experimentsProtocol } from "../../protocol/modules/experiments.js"
import { moduleProtocol } from "../app-service/module-protocol-host.js"
import { createExperimentsProtocol, experimentsBackgroundReaders } from "./experiments/protocol.js"
import { createExperimentsRuntime, experimentsRuntime, type ExperimentsRuntime } from "./experiments/runtime.js"
import { optimizationTool } from "./experiments/tools/optimize.js"
import { runExperimentShellCommand } from "./experiments/tools/run-experiment.js"

/** One experiment tool. `form.shortForm` is the one line of a tool that every tree offers in short form
 *  (ARCH-CONTEXT-038): only an experiment loop calls these tools, and every root chat request carries them. */
function declaration(name: string, action: "shell_exec" | "ui_meta", tool: keyof ExperimentsRuntime["tools"], registryOrder: number, form: { readonly shortForm?: string; readonly shellCommand?: ToolRegistration["shellCommand"] } = {}): ToolDeclaration {
  const { shortForm, shellCommand } = form
  return {
    category: "ambient",
    action,
    cloneInheritance: "reconstruct",
    learningReviewExecutable: false,
    semanticBundle: null,
    personaBaseline: false,
    registryOrder,
    ...(shortForm === undefined ? {} : { shortForm: { trees: "always", summary: shortForm } }),
    registrations: {
      [name]: {
        capabilities: [],
        ...(shellCommand ? { shellCommand } : {}),
        create: ({ modules }) => {
          const runtime = modules.get(experimentsRuntime)
          return runtime ? { tool: runtime.tools[tool] } : { reason: "no experiment session available" }
        },
      },
    },
  }
}

export const experimentsModule = {
  id: "experiments",
  // Every method of the module runs Git and the person's own commands in a shell.
  dependencies: ["bash"],
  runtime: { handle: experimentsRuntime, create: createExperimentsRuntime },
  protocol: moduleProtocol({ contract: experimentsProtocol, create: createExperimentsProtocol, background: experimentsBackgroundReaders }),
  facts: {
    prefixes: ["experiment."], sessionSchemas: () => ExperimentFactSchemas,
    folders: [{ type: "experiment.mode.changed", path: ["workDir"] }, { type: "experiment.initialized", path: ["workDir"] }],
  },
  contributions: [
    { domain: "measurements", id: "experiments", value: { measuredIn: measuredInExperiment } },
    { domain: "skillChildGrants", id: "experiments-finalize", value: { order: 0, create: ({ modules, revision }) => modules.get(experimentsRuntime)?.finalizeGrant(revision) } },
    { domain: "tools", id: "optimize", value: { kind: "tool", name: "optimize", declaration: {
      category: "ambient",
      action: "shell_exec",
      cloneInheritance: "reconstruct",
      learningReviewExecutable: false,
      semanticBundle: null,
      personaBaseline: false,
      registryOrder: 95,
      shortForm: { trees: "always", summary: "Measure a small optimization in chat. Start with a baseline before editing, then compare each trial with the best passing result." },
      registrations: {
        optimize: {
          capabilities: [],
          create: ({ kernel }) => {
            const tool = optimizationTool()
            if (!kernel.shell || !kernel.foregroundBashHold) return { unusable: { tool, reason: "no session shell runtime available" } }
            return {
              tool,
              refine: (planned) => planned.has("bash")
                ? { tool: optimizationTool(planned), requiresGrant: "bash" }
                : { reason: "optimization requires bash" },
            }
          },
        },
      },
    } } },
    { domain: "tools", id: "init_experiment", value: { kind: "tool", name: "init_experiment", declaration: declaration("init_experiment", "shell_exec", "initExperiment", 92, { shortForm: "Initialize the active experiment from its approved charter and measure its baseline and noise floor." }) } },
    // run_experiment stays in full form: its call with no arguments is a real measurement, and a short-form tool
    // answers such a call with its contract and runs nothing (ARCH-TOOLS-058).
    { domain: "tools", id: "run_experiment", value: { kind: "tool", name: "run_experiment", declaration: declaration("run_experiment", "shell_exec", "runExperiment", 93, { shellCommand: runExperimentShellCommand }) } },
    { domain: "tools", id: "log_experiment", value: { kind: "tool", name: "log_experiment", declaration: declaration("log_experiment", "ui_meta", "logExperiment", 94, { shortForm: "Settle and record the pending experiment result." }) } },
    { domain: "promptSections", id: "experiments-active", value: { name: "Experiment loop", description: "How to run the experiment that is active.", because: "It is sent only while an experiment runs." } },
    { domain: "promptFragments", id: "experiments-active", value: {
      order: 1,
      render: async ({ modules }) => {
        const snapshot = await modules.get(experimentsRuntime)?.snapshot()
        return snapshot?.mode.active === true
          ? renderExperimentSystemPromptFragment({ checksCommand: snapshot.configuration?.checksCommand ?? null })
          : undefined
      },
    } },
    { domain: "commands", id: "experiment", value: {
      id: "experiment",
      title: "Experiment",
      description: "Improve something by measuring each change",
      aliases: [],
      execute: async (host, argument) => {
        const session = host.session
        if (!session) return executeExperimentCommand(argument, undefined)
        const run = host.runOwnedCommand
        if (!run) return { kind: "warning", message: "Experiment command execution is unavailable." }
        const { executionCwd } = session
        const { projectRoot } = host.directories
        const projection = createExperimentProjection(host.projectionReader, session.id)
        const readInFlight = (kinds: readonly string[]) => session.readInFlight(kinds)
        const recordMode = async (active: boolean, workDir: string | null, inFlight?: readonly InFlightWrite[]) => {
          const stored = await session.facts().record({ type: "experiment.mode.changed", version: 1, actor: "flywheel", payload: { active, workDir } }, undefined, inFlight)
          if (!stored) throw new Error("Experiment mode could not be recorded.")
          return stored
        }
        return executeExperimentCommand(argument, {
          projectRoot,
          currentDirectory: executionCwd,
          snapshot: () => projection.replay(),
          readCharter: async () => {
            const file = Bun.file(join(executionCwd, ".experiment", "charter.md"))
            return await file.exists() ? file.text() : null
          },
          locateWorktree: (workDir) => locateExperimentWorktree({ workDir, executionCwd, projectRoot, run }),
          validateWorktree: (workDir) => validateExperimentWorktree({ workDir, executionCwd, projectRoot, run }),
          filesAreCommitted: (workDir) => experimentFilesAreCommitted(workDir, run),
          createWorktree: (goal) => createExperimentWorktree({ goal, from: executionCwd, projectRoot, run }),
          recordWorktree: async (worktree) => {
            const stored = await session.facts().record({ type: "experiment.worktree.created", version: 1, actor: "flywheel", payload: worktree })
            if (!stored) throw new Error("The experiment worktree could not be recorded.")
            await projection.apply(stored)
          },
          progress: (message) => session.systemLine(message),
          activate: async (workDir) => { await projection.apply(await recordMode(true, workDir)) },
          // The live runner's operation owns its hold. Without a live runner no
          // operation runs, so a stop retires what a runner would open with by
          // the owner's own rule, in the commit of the mode fact.
          stop: async (workDir, discard) => {
            const operation = session.runtime(experimentsRuntime)?.operation
            const stored = operation
              ? await operation.stop(workDir, discard)
              : await recordMode(false, workDir, await experimentStopRetirement(readInFlight, discard))
            await projection.apply(stored)
          },
          prompt: (input) => session.prompt(input),
          startMethod: (input) => session.startMethod(input),
          interrupt: () => { session.interrupt() },
          interruption: () => findExperimentInterruption(readInFlight),
          overrideAudit: () => session.runtime(experimentsRuntime)?.overrideAudit(),
        })
      },
    } },
    // The experiment-charter and experiment-finalize methods run only on this module's tools (ARCH-STRUCTURE-031).
    { domain: "definitions", id: "experiments", value: { kind: "bundle", root: fileURLToPath(new URL("experiments/definitions", import.meta.url)) } },
    { domain: "settings", id: "experiments", value: { control: "binary", topic: "Agents & workflows", heading: "How agents work", headingRank: 2, shortcutRank: 190, label: "Experiments", description: "Let agents improve something by measuring each change." } },
  ],
  observers: [{
    seam: "chat",
    observer: (context) => {
      const projection = createExperimentProjection(context.projectionReader, context.sessionId)
      const readInFlight = (kinds: readonly string[]) => context.eventStore.readInFlight(context.sessionId, kinds)
      return createExperimentChatObserver({
        active: () => projection.snapshot()?.mode.active === true,
        replay: () => projection.replay(),
        pendingResult: () => findPendingResult(readInFlight),
        interruption: () => findExperimentInterruption(readInFlight),
        record: async (fact) => { await context.writer.record(fact) },
        enqueueSilentSystem: context.enqueueSilentSystem,
        showSystemMessage: context.showSystemMessage,
      })
    },
  }],
  gates: [
    { seam: "toolExecution", gate: experimentToolExecutionGate },
    { seam: "toolExposure", gate: async ({ modules }) => {
      const guard = await modules.get(experimentsRuntime)?.guard()
      return guard?.active ? experimentToolOmissions(guard) : new Map()
    } },
  ],
} as const satisfies FirstPartyModule
