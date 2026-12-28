/** A cloud machine as the execution environment of an agent and of the children that share its directory
 *  (ARCH-RUNTIME-097). */

import { dirname } from "node:path"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { BackgroundWorkRegistry } from "../../../session/control/background-work/background-work.js"
import { EnvironmentUnavailable } from "../../../agent-runtime/llm/routing/runtime-errors.js"
import type { ExecutionEnvironment, WorkCopy } from "../../../agent-runtime/tools/environment/execution-environment.js"
import { LOCAL_ENVIRONMENT } from "../../../agent-runtime/tools/environment/local-environment.js"
import type { KernelToolDeps } from "../../../agent-runtime/tools/kernel-tool-deps.js"
import type { RuntimeTool, RuntimeToolInput, ToolAdmissionContext, ToolContext } from "../../../agent-runtime/tools/types.js"
import { resolveExecutionDirectoryInput } from "../../../../infra/platform/files/directory-authorities.js"
import { below } from "../connection/machine-paths.js"
import { leadWith, workspaceTool } from "../connection/machine-tool.js"
import type { Machine } from "../connection/machine.js"
import { projectCommands } from "./project-command.js"
import type { Landed } from "./files/machine-work.js"
import { MachineChanged, type AgentMachine, type AgentMachineCall } from "./life/agent-machine.js"

type Files = Machine["directories"] | ExecutionEnvironment["files"]

/** How often a call that waits for its machine says so, which also keeps the watchdog of the dispatcher from ending it. */
const WAITING_MS = 15_000

export function createCloudEnvironment({ agent, projectRoot, userDataRoot, release, holdOutput, returnOutput, session: initialSession }: {
  readonly session?: { readonly sessionId: string; readonly registry: BackgroundWorkRegistry }
  /** Keep a parked chat connected until the command has returned its named files. */
  readonly holdOutput?: () => () => void
  readonly returnOutput?: AgentMachine["call"]
  readonly agent: Pick<AgentMachine, "workTree" | "failure" | "inspect" | "call" | "news" | "leftBehind" | "land" | "kept" | "continues" | "leaves">
  readonly projectRoot: string
  readonly userDataRoot: string
  readonly release: WorkCopy["release"]
}): ExecutionEnvironment {
  const { workTree } = agent
  /** The session whose tools were planned last. */
  let planned = initialSession

  /** The machine has its own files outside the work tree. A file that only the project's computer has counts too, because
   *  the read tool reads it there. */
  const either = async (path: string, ask: (files: Files) => Promise<boolean>): Promise<boolean> =>
    await agent.inspect(({ directories }) => ask(directories)) || (!below(workTree, path) && await ask(LOCAL_ENVIRONMENT.files))
  /** Reads `path` where it is. */
  const readFrom = <T>(path: string, read: (files: Files) => Promise<T>): Promise<T> =>
    agent.inspect(async ({ directories }) => await read(below(workTree, path) || await directories.pathExists(path) ? directories : LOCAL_ENVIRONMENT.files))

  const onMachine = (registrationId: string, tool: RuntimeTool, kernel: KernelToolDeps, { writes, script }: { readonly writes: boolean; readonly script: boolean }): RuntimeTool => {
    const { sessionId, backgroundTasks: registry } = kernel
    // A run without a session only plans its tools.
    if (sessionId === undefined || registry === undefined) return tool
    planned = { sessionId, registry }
    const { prepareAdmission, executionPolicy } = tool
    const call = <T>(options: AgentMachineCall, act: (own: RuntimeTool) => Promise<T>): Promise<T> =>
      agent.call(sessionId, registry, options, async (session) => await act(session.tool(registrationId, tool, kernel)))
    const remote: RuntimeTool = {
      ...tool,
      ...(prepareAdmission === undefined ? {} : { prepareAdmission: async (input: RuntimeToolInput, context: ToolAdmissionContext, signal?: AbortSignal) =>
        await call({ signal }, async (own) => await own.prepareAdmission?.(input, context, signal) ?? {}) }),
      ...(executionPolicy === undefined ? {} : { executionPolicy: async (input: RuntimeToolInput, context: ToolContext) => {
        // A policy answers and never throws. What nobody could judge does not run.
        try { return await call({ signal: context.signal }, async (own) => await own.executionPolicy?.(input, context)) } catch (error) { return errorMessage(error) }
      } }),
      async execute(input, context) {
        const { signal, attributionIdentity } = context
        const waiting = setInterval(() => { context.onExecutionOutput?.("Waiting for the cloud machine.") }, WAITING_MS)
        try {
          const result = await call({ writes, runs: registrationId === "bash", signal, attribution: attributionIdentity }, async (own) => {
            clearInterval(waiting)
            return await own.execute(input, context)
          })
          return script ? result : leadWith(agent.news(sessionId) ?? "", result)
        } catch (error) {
          if (error instanceof MachineChanged) return { content: error.message, outcome: "error" }
          throw error
        } finally { clearInterval(waiting) }
      },
    }
    if (registrationId !== "bash") return remote
    return projectCommands(tool, remote, workTree, kernel.readOnly === true, (changes, signal, act) =>
      (changes && returnOutput ? returnOutput : agent.call)(sessionId, registry, { writes: changes, signal }, async session => await act(await session.commandFiles())), holdOutput)
  }

  function land(purpose: "handoff" | "child", signal?: AbortSignal): Promise<Landed>
  function land(purpose: "pause" | "end", signal?: AbortSignal): Promise<Exclude<Landed, { readonly kind: "refused" }>>
  async function land(purpose: Parameters<AgentMachine["land"]>[0], signal?: AbortSignal): Promise<Landed> { return await agent.land(purpose, signal) }

  return {
    label: "cloud",
    /** Known before the machine starts, so the first model request does not wait for it. */
    async facts(cwd) {
      if (agent.failure) throw new EnvironmentUnavailable(agent.failure.message, { cause: agent.failure })
      return { kind: "environment", workingDirectory: cwd, isGitRepo: true, isWorktree: false, platform: "linux", shell: "bash", osVersion: "Linux", remote: true }
    },
    async snapshot(scope, home) {
      // A child can start in a directory that only the machine has. Then the nearest one here stands for it.
      const { files } = LOCAL_ENVIRONMENT
      let { executionCwd } = scope
      while (executionCwd !== workTree && below(workTree, executionCwd) && (!await files.pathExists(executionCwd) || await files.fileExists(executionCwd))) executionCwd = dirname(executionCwd)
      const { envBlock } = await home({ ...scope, executionCwd })
      return { envBlock: envBlock.replace(`Architecture: ${process.arch}`, "Architecture: arm64") }
    },
    // A directory outside the work tree is one of the project's computer, where another child can work.
    directory: async (from, requested, label) => below(workTree, resolveExecutionDirectoryInput(from, requested))
      ? await agent.inspect(({ directories }) => directories.directory(from, requested, label)) : await LOCAL_ENVIRONMENT.directory(from, requested, label),
    mutationPath: (path) => agent.inspect(({ directories }) => directories.canonicalPath(path, true)),
    files: {
      canonicalPath: (path) => readFrom(path, (files) => files.canonicalPath(path)),
      pathExists: async (path) => await either(path, (files) => files.pathExists(path)),
      fileExists: async (path) => await either(path, (files) => files.fileExists(path)),
      readText: (path, maxBytes) => readFrom(path, (files) => files.readText(path, maxBytes)),
    },
    async loadImage(path, context) {
      if (!planned) throw new Error("No tool of the agent runs on a cloud machine yet.")
      return await agent.call(planned.sessionId, planned.registry, {}, async (session) => await session.readImage(path, context, { projectRoot, userDataRoot }))
    },
    tool(registrationId, tool, kernel) {
      const kind = workspaceTool(registrationId)
      return kind ? onMachine(registrationId, tool, kernel, kind) : tool
    },
    // The files that the edits change are not here.
    streamingEditValidation: () => undefined,
    workCopy: {
      holds: (path) => below(workTree, path),
      leftBehind: agent.leftBehind, land, kept: agent.kept,
      continues: agent.continues, childEnded: agent.leaves, release,
    },
  }
}
