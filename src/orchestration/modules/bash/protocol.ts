import { Effect, Fiber } from "effect"
import { moduleRuntimeHandle, NO_MODULE_RUNTIMES, type ModuleRuntimes } from "../../../infra/definitions/modules/module-runtime.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { processLoginShellPath } from "../../../infra/environment/login-shell-path.js"
import { directoryExists } from "../../../infra/platform/files/directory-authorities.js"
import { resolveSessionDir, sessionScratchDir } from "../../../infra/platform/files/paths.js"
import { redactSecrets } from "../../../infra/redact-secrets.js"
import { newPersonShellId, projectShellFor } from "../../../infra/substrate/person-shell.js"
import type { ProtocolModuleMutationResult } from "../../../protocol/modules.js"
import type { bashProtocol } from "../../../protocol/modules/bash.js"
import { moduleDisabledReason } from "../../../protocol/runtime/module-ids.js"
import { personShellProblem } from "../../../protocol/session/person-shell-command.js"
import { bridgeExternalPromise } from "../../agent-runtime/external-promise-bridge.js"
import { defaultBashOperations, shellDialect, shellPolicyOptions } from "../../agent-runtime/tools/bash/bash.js"
import { DEFAULT_EXECUTION_OUTPUT_THROTTLE_MS } from "../../agent-runtime/tools/bash/execution/shell-execution.js"
import { interceptBashCommand } from "../../agent-runtime/tools/bash/policy/bash-command-policy.js"
import { hasShellBackgroundJob } from "../../agent-runtime/tools/bash/policy/bash-parser.js"
import { createToolEnvironmentFactory } from "../../agent-runtime/tools/bash/shell-environment.js"
import { harnessShellRestriction, restrictedLauncher, type ShellRestriction } from "../../agent-runtime/tools/bash/shell-restriction.js"
import { NO_CAPABILITY_ACCESS, type ToolContext } from "../../agent-runtime/tools/types.js"
import type { ModuleProtocolRuntime, ModuleProtocolServices } from "../../app-service/module-protocol-host.js"
import type { ChatModuleHost, ChatModuleHostInput } from "../../chat/chat-module-host.js"
import { moduleRequirementsForContribution } from "../../module-contract/module-requirements.js"
import { encodePersonShellContent } from "../../session/conversation/tree/conversation-message-entry.js"

type Result = ProtocolModuleMutationResult<"bash.run">
interface BashHost extends ChatModuleHost {
  run(command: string, modules: ModuleRuntimes): Promise<Result>
}

export const bashHost = moduleRuntimeHandle<BashHost>("bash")
const log = Log.create({ service: "project-shell" })

function refuse(sessionId: string, reason: string, error: string): Result {
  log.info("project command refused", { sessionId, reason })
  return { ok: false, error: redactSecrets(error) }
}

/** Admit through the chat's current policy without preparing an agent request.
 * The session owns both launch and settlement, not the module or a turn. */
export function createBashHost({ deps, background, state, emit }: ChatModuleHostInput): BashHost | undefined {
  const { projectRoot, stateDir, userDataRoot, sessionId, spawnOwned } = deps
  if (!spawnOwned || deps.headless || deps.capabilityAccess?.unattended) return undefined
  const platform = process.platform
  const shell = projectShellFor(platform)
  const environment = createToolEnvironmentFactory({
    operations: defaultBashOperations, platform, execPath: process.execPath,
    loginShellPath: () => processLoginShellPath.current(),
  })

  const launch = async (command: string, modules: ModuleRuntimes, signal: AbortSignal): Promise<Result> => {
    const admission = await (deps.capabilityAccess ?? NO_CAPABILITY_ACCESS).admit({
      operation: "Run a shell command", required: moduleRequirementsForContribution("chatHosts", "bash"),
    })
    if (!admission.ok) return refuse(sessionId, "disabled", admission.reason)
    if (!directoryExists(projectRoot)) return refuse(sessionId, "directory", `Project directory not found: ${projectRoot}`)
    let restriction: ShellRestriction | undefined
    try {
      restriction = harnessShellRestriction(process.env)
    } catch (error) {
      return refuse(sessionId, "restriction", `The shell cannot run here: ${errorMessage(error)}.`)
    }
    const id = newPersonShellId()
    const scratchDir = sessionScratchDir(resolveSessionDir(sessionId, stateDir))
    const context: ToolContext = {
      sessionId, conversationId: deps.conversationId, projectRoot, stateDir, executionCwd: projectRoot, userDataRoot,
      toolUseId: id, artifactScopeId: sessionId, retrievalSessionId: sessionId, scratchDir,
      signal, backgroundSignal: background.signal,
    }
    const guard = await deps.enforcedShellWriteGuard?.() ?? true
    let detached = false
    const refusal = await interceptBashCommand(command, {
      ...shellPolicyOptions(context, projectRoot, platform, false, guard),
      onProgram(name) {
        detached ||= platform === "win32"
          ? /^(?:start-job|start-process|start|saps)$/i.test(name)
          : name === "nohup" || name === "disown" || name === "setsid"
      },
    })
    if (detached || hasShellBackgroundJob(command, shellDialect(platform))) return refuse(sessionId, "background", "Run the command without a background job. You can stop it from the session.")
    if (refusal) return refuse(sessionId, "command-policy", refusal.message)
    const execution = deps.moduleSelection().gates.find((entry) => entry.seam === "toolExecution")
    if (execution) {
      const input = { command }
      const decision = await execution.gate({
        call: { id, name: "bash", input }, tool: "bash", input, shell: { command, cwd: projectRoot },
        executionCwd: projectRoot, sessionId, modules, preparedReservedPaths: [], projectionReader: deps.infra.projectionReader,
      })
      if (decision.kind === "veto") return refuse(sessionId, "module-policy", decision.reason)
    }
    const env = await environment(context)
    const description = redactSecrets(command)
    await background.shell.run({
      command, context, spawnOwned: restrictedLauncher(restriction, spawnOwned), env, platform, operations: defaultBashOperations,
      foreground: false, rawOutput: true, tempDir: scratchDir, executionOutputThrottleMs: DEFAULT_EXECUTION_OUTPUT_THROTTLE_MS,
      personShell: {
        description,
        async record() {
          signal.throwIfAborted()
          const content = encodePersonShellContent({ shell, projectRoot, command: description })
          await deps.treeWriter.commitSystemMessage({ id, displayOnly: true, content })
        },
        failed(processId) {
          // No process entered the registry, so no exit will settle this row. The failure was seen, which equal
          // times would deny (`endWasSeen`).
          const now = Date.now()
          emit("tool.background_command.recorded", { sessionId, data: {
            toolUseId: id, processId, description, state: "settled", status: "failed", startedAtMs: now - 1, settledAtMs: now,
          } })
        },
      },
    })
    log.info("project command launched", { sessionId, toolUseId: id, shell })
    return { ok: true }
  }
  return {
    async run(command, modules) {
      const fiber = !state.ended && background.run(() => bridgeExternalPromise((signal) => launch(command, modules, signal)).owned)
      if (!fiber) return refuse(sessionId, "closed", "The session has closed.")
      return Effect.runPromise(Fiber.join(fiber))
    },
    async dispose() {},
  }
}

/** Only an explicit shell mutation can open the host. A refusal never sends a chat message. */
export function createBashProtocol(services: ModuleProtocolServices): ModuleProtocolRuntime<typeof bashProtocol> {
  return {
    serve: {},
    mutate: {
      async "bash.run"({ sessionId, command }) {
        const problem = personShellProblem(command)
        if (problem) return refuse(sessionId, "input", problem)
        if (!services.enabled()) return refuse(sessionId, "disabled", moduleDisabledReason(["bash"]))
        try {
          const entry = services.sessionStore.get(sessionId)
          const kind = entry?.kind ?? (await services.manager.read(sessionId))?.kind
          if (kind !== "chat") return refuse(sessionId, "not-chat", "Shell commands run in a session, not in an agent.")
          const runner = entry?.runner ?? await services.openCommandHost?.(sessionId)
          if (!services.enabled()) return refuse(sessionId, "disabled", moduleDisabledReason(["bash"]))
          const host = runner?.chatModuleHosts.get(bashHost)
          if (!runner || !host) return refuse(sessionId, "unavailable", "Shell commands are unavailable in this session.")
          return await host.run(command, runner.moduleRuntimes ?? NO_MODULE_RUNTIMES)
        } catch {
          return refuse(sessionId, "launch", "The shell command could not start.")
        }
      },
    },
    dispose() {},
  }
}
