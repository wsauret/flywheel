import { createOrderedLane } from "../../../../infra/async/ordered-lane.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { unlandedText } from "../../../../infra/substrate/file-mutations/unlanded-work.js"
import { LOCAL_ENVIRONMENT } from "../../../agent-runtime/tools/environment/local-environment.js"
import type { RuntimeTool, RuntimeToolInput } from "../../../agent-runtime/tools/types.js"
import type { OpenedEnvironment } from "../../../module-contract/module-execution-environments.js"
import type { BackgroundWorkRegistry } from "../../../session/control/background-work/background-work.js"
import { workspaceTool } from "../connection/machine-tool.js"
import { createCloudEnvironment } from "./cloud-environment.js"
import type { AgentMachine } from "./life/agent-machine.js"

export interface MachineLease {
  readonly agent: AgentMachine
  /** The first cause wins. Resolves when the release is durable. */
  readonly release: AgentMachine["release"]
}

export interface ChatWorkspace extends OpenedEnvironment {
  /** Wait for any pending drain before deciding if this placement still owns a worker. */
  leased?(): Promise<boolean>
}

/** One tool plan can serve many turns, including while the project first gains an image. Keep a running
 *  lease, but let a new placement see the current setting. Admission and execution share one tool. */
export async function managedChat({ destination, continued, open }: {
  readonly continued: boolean
  readonly destination: () => string | undefined
  readonly open: (continued: boolean) => Promise<ChatWorkspace | undefined>
}): Promise<OpenedEnvironment> {
  const lane = createOrderedLane()
  // An adopted lease can be from a different destination, even when the current setting is local.
  let key = continued ? null : destination()
  let selected: ChatWorkspace = await open(continued) ?? LOCAL_ENVIRONMENT
  const select = () => lane.run(async () => {
    if (await selected.leased?.()) return selected
    const next = destination()
    if (key !== next) {
      selected = await open(false) ?? LOCAL_ENVIRONMENT
      key = next
    }
    return selected
  })
  return {
    get workCopy() { return selected.workCopy },
    facts: async cwd => (await select()).facts(cwd),
    snapshot: async (scope, home) => (await select()).snapshot(scope, home),
    directory: async (...args) => (await select()).directory(...args),
    mutationPath: async path => (await select()).mutationPath(path),
    loadImage: async (...args) => (await select()).loadImage(...args),
    files: {
      canonicalPath: async path => (await select()).files.canonicalPath(path),
      fileExists: async path => (await select()).files.fileExists(path),
      pathExists: async path => (await select()).files.pathExists(path),
      readText: async (...args) => (await select()).files.readText(...args),
    },
    streamingEditValidation: () => undefined,
    park: () => lane.run(async () => { await selected.park?.() }),
    tool(id, local, kernel) {
      if (!workspaceTool(id)) return local
      const calls = new WeakMap<RuntimeToolInput, RuntimeTool>()
      const forCall = async (input: RuntimeToolInput) => {
        const admitted = calls.get(input)
        if (admitted) return admitted
        const tool = (await select()).tool(id, local, kernel)
        calls.set(input, tool)
        return tool
      }
      return {
        ...local,
        async prepareAdmission(input, context, signal) {
          const tool = await forCall(input)
          const prepared = await tool.prepareAdmission?.(input, context, signal) ?? {}
          if (prepared.repair) calls.set(prepared.repair.input, tool)
          return prepared
        },
        async executionPolicy(input, context) {
          try { return await (await forCall(input)).executionPolicy?.(input, context) }
          catch (error) { return errorMessage(error) }
        },
        async execute(input, context) { return (await forCall(input)).execute(input, context) },
      }
    },
  }
}

/** A chat's tool plan outlives a worker. The plan keeps one environment, while a park gives back only the
 *  machine. A watch holds it through the park, including changes made after the turn's last landing. */
export async function createChatEnvironment({ projectRoot, userDataRoot, sessionId, workTree, registry, claim, onFailure, signal, continued }: {
  readonly projectRoot: string
  readonly userDataRoot: string
  readonly sessionId: string
  readonly continued: boolean
  readonly workTree: string
  readonly registry: BackgroundWorkRegistry
  readonly claim: () => Promise<MachineLease>
  readonly onFailure: (message: string) => void
  readonly signal: AbortSignal | undefined
}): Promise<ChatWorkspace> {
  const lane = createOrderedLane()
  let current: MachineLease | undefined
  if (continued) {
    current = await claim()
    try {
      await current.agent.continues(sessionId, registry, signal)
    } catch (error) {
      await current.release("handed_over")
      throw error
    }
  }
  let outputs = 0
  // A completed handoff already reported its result to the loop. Only a later writer invalidates it.
  let verdict: "settled" | "handed_over" | undefined
  let unobserve: (() => void) | undefined
  const resume = () => {
    unobserve?.()
    unobserve = undefined
  }
  const acquire = () => lane.run(async () => {
    resume()
    current ??= await claim()
    verdict = undefined
    return current.agent
  })
  const running = () => outputs > 0 || [...registry.liveCommands().values()].some(command => command.owner === "machine")
  const release = (cause: Parameters<MachineLease["release"]>[0]) => {
    resume()
    const use = current
    current = undefined
    // After a failed capture the next use must reconnect to this destination, not request a new one.
    return use?.release(cause === "settled" ? verdict ?? cause : cause)
  }
  const drained = () => {
    if (running() || !unobserve) return
    resume()
    void park()
  }
  const watchEnd = () => {
    unobserve = registry.observeWorkChanges(drained)
    drained()
  }
  const land: AgentMachine["land"] = async (purpose, stop) => {
    if (!current) return { kind: "landed" }
    const final = !running() && (purpose === "handoff" || purpose === "end")
    try {
      const result = await current.agent.land(purpose, stop)
      if (final && result.kind !== "refused") verdict = result.kind === "landed" || result.work.kept ? "settled" : "handed_over"
      return result
    } catch (error) {
      if (final && (purpose === "end" || !stop?.aborted)) verdict = "handed_over"
      throw error
    }
  }
  const park = (): Promise<void> => lane.run(async () => {
    if (!current) return
    resume()
    const keep = running()
    if (!verdict) {
      try {
        const result = await land(keep ? "child" : "end", AbortSignal.timeout(120_000))
        if (result.kind !== "landed") onFailure(result.kind === "refused" ? result.text : unlandedText(result.work))
      } catch (error) {
        onFailure(unlandedText({ reason: errorMessage(error), ...current.agent.kept() }))
      }
    }
    if (keep) watchEnd()
    else await release("settled")
  })
  if (continued) watchEnd()

  const environment = createCloudEnvironment({
    projectRoot, userDataRoot, session: { sessionId, registry }, release: cause => { void lane.run(() => release(cause)) },
    holdOutput: () => {
      outputs++
      return () => { outputs--; drained() }
    },
    // A background return belongs to the parked turn, not to a new workspace call.
    returnOutput: async (id, commands, options, act) => {
      if (!current) throw new Error("The staging machine is no longer available.")
      return current.agent.call(id, commands, options, act)
    },
    agent: {
      workTree,
      get failure() { return current?.agent.failure },
      inspect: async question => (await acquire()).inspect(question),
      call: async (id, commands, options, act) => (await acquire()).call(id, commands, options, act),
      news: id => current?.agent.news(id),
      leftBehind: async stop => current?.agent.leftBehind(stop),
      kept: () => current?.agent.kept() ?? { files: [] },
      land: (purpose, stop) => lane.run(() => land(purpose, stop)),
      continues: async (id, commands) => { await current?.agent.continues(id, commands) },
      leaves: id => { current?.agent.leaves(id) },
    },
  })
  return { ...environment, park, leased: () => lane.run(() => current !== undefined || verdict === "handed_over") }
}
