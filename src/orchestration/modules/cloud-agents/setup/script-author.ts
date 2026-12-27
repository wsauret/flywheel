import { createHash } from "node:crypto"
import { Log } from "../../../../infra/diagnostics/log.js"
import { durationMs } from "../../../../infra/diagnostics/operation-log.js"
import { ownedCommandRunner } from "../../../../infra/owned-command.js"
import { resolveSessionRoles } from "../../../agent-runtime/request/roles/session-roles.js"
import { formatAgentFailure } from "../../../agent-runtime/runner/failure-message.js"
import { createAgentGeneration } from "../../../agent-runtime/runner/turn-host/host.js"
import type { RuntimeTool } from "../../../agent-runtime/tools/types.js"
import { failureTerminal, type RoleHold } from "../../../agent-runtime/types.js"
import type { RoleResolver } from "../../../config/roles.js"
import type { FirstPartyModuleComposition } from "../../../module-contract/module-catalog.js"
import type { ModuleProjectTask, ProjectTaskServices } from "../../../module-contract/module-project-task.js"
import { assessmentRefusal } from "../image/prepare-image.js"
import { isPrivateFile } from "../landing/project-files.js"
import { publishScript, readScript } from "./script-file.js"
import { SCRIPT_PROMPT, scriptTask } from "./script-prompt.js"
import { decodeScriptRequest, type ScriptAnswer, type ScriptRequest } from "./script-request.js"
import { createScriptTools, holdsCredential, listProjectFiles, maskEvidence, safeDiagnostic, type Submission, withheldValues } from "./script-tools.js"

const log = Log.create({ service: "cloud-agents" })

/** The requests of one script. Reading a project takes about ten. */
const MAX_REQUESTS = 40

/** The model access of the project with no tool, prompt text, or runtime of any module, so the model holds `tools` and
 *  nothing else. */
function onlyTools(base: FirstPartyModuleComposition, tools: readonly RuntimeTool[]): FirstPartyModuleComposition {
  const providers = base.contributions.filter(({ domain }) => domain === "providers")
  const serving = new Set(providers.map(({ module }) => module))
  return {
    ...base,
    enabledModuleIds: base.enabledModuleIds.filter((id) => serving.has(id)),
    backgroundWorkProducerIds: [], observers: [], gates: [],
    contributions: [
      ...providers,
      ...tools.map((tool, registryOrder) => ({
        domain: "tools" as const, id: tool.name, module: "cloud-agents", value: {
          kind: "tool" as const, name: tool.name, declaration: {
            action: tool.action, category: "core" as const, cloneInheritance: "reconstruct" as const, learningReviewExecutable: false, semanticBundle: null, personaBaseline: false, registryOrder,
            registrations: { [tool.name]: { capabilities: [], create: () => ({ tool }) } },
          },
        },
      })),
    ],
  }
}

/** Runs the model until it handed in a script. It works on the project's computer in every case, also for a project whose
 *  agents run on machines, because the image that a machine starts from is what it repairs. */
async function askModel(services: ProjectTaskServices, brief: string, toolsFor: (submit: (submission: Submission) => void) => readonly RuntimeTool[], signal: AbortSignal): Promise<Submission> {
  const { directories } = services
  const models = await services.models()
  let submission: Submission | undefined
  let requests = 0
  const startedAt = performance.now()
  const composition = onlyTools(models.moduleSelection(), toolsFor((next) => { submission = next }))
  const resolveRoles: RoleResolver = async (capture) => resolveSessionRoles({ defaults: {}, overrides: {} }, capture ?? await models.captureProviderConnection(), directories.userDataRoot)
  const roleHold: RoleHold = {}
  const host = createAgentGeneration({ createRunner: models.createAgent })
  try {
    const { terminal } = await host.runTurn({
      createContextOptions: () => ({
        purpose: { kind: "headless-task", prompt: { kind: "literal", systemPrompt: SCRIPT_PROMPT } },
        requestSelection: (roles) => ({ roleId: "chat", ...roles.get("chat") }),
        resolveRoles, roleHold,
        captureProviderConnection: models.captureProviderConnection,
        moduleSelection: () => composition,
        ...directories,
        runtimeSurfaces: {}, memorySnapshot: null, agentsMd: "",
        maxLLMCalls: MAX_REQUESTS,
        conversation: { kind: "stateless" },
        lifecycle: { kind: "one-shot", signal },
        onEvent: (event) => { if (event.type === "model.usage.measured") requests += 1 },
      }),
      message: brief,
      resilience: { signal },
    })
    signal.throwIfAborted()
    if (submission !== undefined) return submission
    const failure = failureTerminal(terminal)
    throw new Error(failure === null ? "The model ended without a setup script." : `The model could not write the setup script. ${formatAgentFailure(failure)}`)
  } finally {
    await host.settle()
    log.info("setup script author ended", { outcome: submission?.kind ?? "none", requests, durationMs: durationMs(startedAt) })
  }
}

/** What the model gets of the build that failed, or why it gets nothing. */
function diagnosticOf({ privateFiles, log: output, reason }: NonNullable<ScriptRequest["failedBuild"]>, projectRoot: string, withheld: readonly string[]) {
  const values = privateFiles === undefined ? "outdated" : withheldValues(projectRoot, withheld, privateFiles)
  if (values === "outdated") return { kind: "outdated" } as const
  const safe = (text: string): string | undefined => values === "too-large" ? undefined : safeDiagnostic(text, values)
  const readable = safe(output)
  return readable === undefined
    ? { kind: "blocked", reason: "The build log can hold values that no model may get, and nothing else in it says what failed. Read the log, correct .agents/setup by hand, then try again." } as const
    : { kind: "diagnostic", reason: safe(reason) ?? "The build failed.", log: readable } as const
}

async function writeScript({ inspect, failedBuild, assess = false, knownDigest }: ScriptRequest, services: ProjectTaskServices, signal: AbortSignal): Promise<ScriptAnswer> {
  const { projectRoot } = services.directories
  const run = ownedCommandRunner(services.launcher)
  const guidance = await services.guidance((path) => isPrivateFile(path.replaceAll("\\", "/")), inspect ? "published" : "refresh")
  const { instructions, skills, packages, namespaces, readSkill } = guidance
  // A script edit changes the image inputs, not the guidance that starts a model run.
  const digest = createHash("sha256").update(JSON.stringify([instructions, skills, packages, namespaces])).digest("hex")
  if (inspect) return { kind: "guidance", digest }
  if (failedBuild === undefined && knownDigest === digest) return { kind: "kept" }
  if (assess && failedBuild === undefined) {
    const reason = await assessmentRefusal(projectRoot, run, signal)
    if (reason) return { kind: "blocked", reason }
  }
  const baseline = await readScript(projectRoot, run, signal)
  if (baseline.kind === "blocked") return baseline
  // Somebody saved a script since the project was read. The next build shows whether it works.
  if (failedBuild === undefined ? !assess && baseline.text !== undefined : !baseline.isIn(failedBuild.setupScript)) return { kind: "kept" }
  // The model would get the script without its secret, and then write it back so.
  if (baseline.text !== undefined && holdsCredential(baseline.text)) return { kind: "blocked", reason: ".agents/setup holds what looks like a secret, so no model gets it. Take the secret out or correct the script by hand, then try again." }
  const before = baseline.text
  const { files, withheld } = await listProjectFiles(projectRoot, run, signal)
  const diagnostic = failedBuild && diagnosticOf(failedBuild, projectRoot, withheld)
  if (diagnostic !== undefined && diagnostic.kind !== "diagnostic") return diagnostic
  const evidence = maskEvidence([
    instructions, guidance.memory(),
    "Installed skills:", skills,
    "Tool servers on the project computer:", ...namespaces.map(({ name, description }) => `${name}: ${description}`),
  ].join("\n"))
  const allowKeep = before !== undefined && failedBuild === undefined
  const submission = await askModel(services, scriptTask(before, diagnostic, evidence, assess), (submit) => createScriptTools({ projectRoot, files, before, run, signal, submit, assess, allowKeep, readSkill }), signal)
  if (submission.kind === "blocked") return submission
  const { script, discovery } = submission
  const access = discovery ? { assessment: { ...discovery, digest } } : {}
  if (script === before) {
    const current = await readScript(projectRoot, run, signal)
    return current.kind === "script" && current.text === before ? { kind: "kept", ...access } : { kind: "kept" }
  }
  const published = await publishScript(projectRoot, script, baseline, signal)
  return published.kind === "written" ? { ...published, ...access } : published
}

export const writeScriptTask: ModuleProjectTask = {
  run: async (input, services, signal) => await writeScript(decodeScriptRequest(input), services, signal),
}
