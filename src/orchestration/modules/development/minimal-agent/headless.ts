import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { machine, release, type, userInfo } from "node:os"
import { join, resolve } from "node:path"
import { Effect, Exit, Scope } from "effect"
import { Log } from "../../../../infra/diagnostics/log.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { canonicalDirectory, type StartupDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { foldersAt } from "../../../../infra/projects/project-place.js"
import type { LauncherScope } from "../../../../infra/process-supervisor.js"
import { runOwnedCommand } from "../../../../infra/owned-command.js"
import type { ConversationMessage } from "../../../../infra/providers/llm/conversation/conversation-message.js"
import type { ReasoningEffort } from "../../../../infra/providers/llm/models/models.js"
import { createKeyResolver, createOwnedCredentialCommandRunner } from "../../../../infra/providers/auth/resolve-key.js"
import { acquireSharedProviderAvailability, disposeSharedProviderAvailability } from "../../../agent-runtime/llm/routing/shared-provider-availability.js"
import { resolveHeadlessAuthProfile, withHeadlessProfileRuntime } from "../../../app-service/auth/headless/headless-profile-runtime.js"
import { createInstalledDefinitionRegistry } from "../../../app-service/definitions/definition-catalog.js"
import { AuthProfileManager } from "../../../auth/auth-profile-manager.js"
import { publishCustomProvidersFromConfig } from "../../../config/custom-providers.js"
import { startModulePolicy } from "../../../config/policy/module-policy.js"
import { captureRuntimeConfigRequest } from "../../../config/request-config.js"
import { createRuntimeConfigOwner } from "../../../config/runtime-config-owner.js"
import { composeRealmModuleSnapshot, installedAccessProviderIds } from "../../../module-contract/module-composition.js"
import { createBashRunner } from "./bash.js"
import { contextBlock, shellName, type EnvironmentFacts } from "./context.js"
import { bashTool, systemPrompt } from "./instructions.js"
import { runLoop, type LoopResult, type RequestUsage } from "./loop.js"
import { createModelCaller } from "./model.js"
import { EditableTranscript } from "./transcript.js"

const log = Log.create({ service: "minimal-agent" })

/** One headless run of the minimal agent. */
export interface HeadlessRunOptions {
  /** The directory that the agent works in. */
  readonly project: string
  /** The first message, the task. */
  readonly message: string
  readonly model: string
  readonly effort: ReasoningEffort
  /** Where transcript.json, result.json, and the saved command output go. */
  readonly sessionDirectory: string
  /** Loads the project's AGENTS.md files and skills into the first message, as upstream does in a trusted folder. */
  readonly projectInstructions: boolean
  readonly maxCostUsd?: number
}

/** The account name that commands run as, as upstream names it. */
function accountName(): string {
  try {
    return userInfo().username
  } catch {
    return "the current user"
  }
}

function operatingSystem(): string {
  if (type() !== "Darwin") return `${type()} ${release()}`
  const plist = readFileSync("/System/Library/CoreServices/SystemVersion.plist", "utf8")
  return `macOS ${/<key>ProductVersion<\/key>\s*<string>([^<]*)<\/string>/.exec(plist)?.[1] ?? ""}`
}

function localDate(): string {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`
}

async function environmentFacts(launcher: LauncherScope, cwd: string): Promise<EnvironmentFacts> {
  const git = await runOwnedCommand(launcher, ["git", "-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"], { cwd, timeoutMs: 5_000 })
  const gitRoot = git.exitCode === 0 && git.stdout.trim() !== "" ? git.stdout.trim() : undefined
  return { os: operatingSystem(), machine: machine(), shell: shellName(process.env["SHELL"]), date: localDate(), gitRoot }
}

function sum(requests: readonly RequestUsage[], field: "input" | "cached" | "cacheWrite" | "output" | "reasoning"): number {
  return requests.reduce((total, request) => total + request[field], 0)
}

/** How a run ended: the loop's result, or `setup_error` when no auth profile, model client, or usage authority could
 *  serve it. */
interface RunOutcome {
  readonly status: LoopResult["status"] | "setup_error"
  readonly summary: string
  readonly turns: number
}

/**
 * Runs the minimal agent once on `options.message`, on the model's normal Flywheel route in the auth profile that
 * the environment or the project's binding selects, until it replies without a tool call or a stop condition holds.
 * Writes transcript.json and result.json into the session directory, also when the run cannot start, and returns the
 * process exit code and the text for the person: the final reply, or why the run stopped. Every job that a command
 * left running ends with the run. Throws only when this platform has no bash or the project directory does not exist.
 */
export async function runHeadless(options: HeadlessRunOptions, startup: StartupDirectories, launcher: LauncherScope): Promise<{ readonly exitCode: number; readonly text: string }> {
  const shell = Bun.which("bash")
  if (shell === null) throw new Error("The minimal agent runs its commands in bash, and this platform has no bash on PATH; it runs on macOS and Linux.")
  const project = canonicalDirectory(options.project, "project directory")
  // The project, not the directory that launched the run, owns its auth profile binding and its definitions.
  const directories: StartupDirectories = { userDataRoot: startup.userDataRoot, accountHome: startup.accountHome, ...foldersAt(startup.userDataRoot, project), executionCwd: project }
  const sessionDirectory = resolve(options.sessionDirectory)
  mkdirSync(sessionDirectory, { recursive: true })
  const transcript = new EditableTranscript(sessionDirectory)
  const context = contextBlock(project, await environmentFacts(launcher, project), options.projectInstructions)
  const task: ConversationMessage[] = [{ kind: "user", content: `${context}${options.message.trim()}\n` }]
  transcript.save(task)
  const runId = randomUUID()
  const sessionKey = `minimal-agent-${runId}`
  const started = performance.now()
  const requests: (RequestUsage & { readonly turn: number })[] = []
  let authProfile: string | undefined
  const commands = launcher.open({ priority: "background" })

  const run = async (): Promise<LoopResult> => {
    const { userDataRoot } = directories
    const runtimeConfig = await createRuntimeConfigOwner({ userDataRoot, project: directories, watch: false })
    try {
      publishCustomProvidersFromConfig(runtimeConfig.snapshot().config)
      const modules = await startModulePolicy({ userDataRoot }, runtimeConfig)
      try {
        const moduleSelection = composeRealmModuleSnapshot(modules.policy.state())
        const definitions = createInstalledDefinitionRegistry(directories)
        const config = runtimeConfig.snapshot().config
        const profile = await resolveHeadlessAuthProfile(new AuthProfileManager({ ...directories, config: () => config }))
        authProfile = profile.id
        const requestConfig = captureRuntimeConfigRequest(runtimeConfig.snapshot(), profile.id)
        const resolveKey = createKeyResolver(createOwnedCredentialCommandRunner(launcher))
        acquireSharedProviderAvailability(userDataRoot, installedAccessProviderIds)
        try {
          return await withHeadlessProfileRuntime({
            userDataRoot,
            profile,
            moduleSelection: () => moduleSelection,
            allowTrainingRoutes: requestConfig.allowTrainingRoutes,
            resolveKey,
            captureRuntimeConfig: () => requestConfig,
            workflowPreparation: { ...directories, definitions, moduleSelection, launcher, resolveKey, capabilities: modules.policy },
          }, async (deps) => {
            if (deps.usageProfile === undefined) throw new Error(`The auth profile ${profile.id} has no usage authority, so the run's usage cannot be recorded`)
            const scope = Effect.runSync(Scope.make())
            try {
              const client = await deps.createLLMClient(options.model, moduleSelection, requestConfig, { providerSessionKey: sessionKey, scope })
              return await runLoop({
                transcript,
                items: task,
                callModel: createModelCaller({
                  client,
                  systemPrompt: systemPrompt(transcript.path),
                  tools: [bashTool(accountName(), project)],
                  effort: options.effort,
                  sessionKey,
                  executionCwd: project,
                  cacheRetentionPolicies: requestConfig.cacheRetentionPolicies,
                  usageProfile: deps.usageProfile,
                }),
                runBash: createBashRunner({ launcher: commands, shell, workdir: project, outputDirectory: join(sessionDirectory, "log", "outputs") }),
                ...(options.maxCostUsd === undefined ? {} : { maxCostUsd: options.maxCostUsd }),
                onUsage: (turn, usage) => { requests.push({ turn, ...usage }) },
              })
            } finally {
              await Effect.runPromise(Scope.close(scope, Exit.void))
            }
          })
        } finally {
          await disposeSharedProviderAvailability()
        }
      } finally {
        await modules.dispose()
      }
    } finally {
      await runtimeConfig.dispose()
    }
  }

  let outcome: RunOutcome
  try {
    outcome = await run()
  } catch (error) {
    outcome = { status: "setup_error", summary: errorMessage(error), turns: 0 }
  } finally {
    await commands.close()
  }
  const wallTimeS = (performance.now() - started) / 1_000
  const unpriced = requests.some((request) => request.coverage !== "unmeasured" && request.estimatedCostUsd === undefined)
  const estimatedCostUsd = unpriced ? null : requests.reduce((total, request) => total + (request.estimatedCostUsd ?? 0), 0)
  const result = {
    model: options.model,
    effort: options.effort,
    authProfile: authProfile ?? null,
    stopReason: outcome.status,
    summary: outcome.summary,
    turns: outcome.turns,
    wallTimeS: Math.round(wallTimeS * 10) / 10,
    transcriptEdits: transcript.editCount(),
    billing: [...new Set(requests.map((request) => request.billing))],
    totals: {
      input: sum(requests, "input"),
      cached: sum(requests, "cached"),
      cacheWrite: sum(requests, "cacheWrite"),
      output: sum(requests, "output"),
      reasoning: sum(requests, "reasoning"),
      estimatedCostUsd,
    },
    requests,
  }
  writeFileSync(join(sessionDirectory, "result.json"), `${JSON.stringify(result, null, 1)}\n`)
  const failed = outcome.status === "error" || outcome.status === "setup_error"
  log.info("run finished", { runId, model: options.model, stopReason: outcome.status, turns: outcome.turns, attempts: requests.length, inputTokens: result.totals.input, outputTokens: result.totals.output, transcriptEdits: transcript.editCount(), durationMs: Math.round(wallTimeS * 1_000) })
  return { exitCode: failed ? 1 : 0, text: outcome.summary }
}
