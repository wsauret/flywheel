import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { EnvironmentUnavailable } from "../../agent-runtime/llm/routing/runtime-errors.js"
import { createAgentEnvironment } from "../../agent-runtime/runner/agent-environment.js"
import type { EmitFn } from "../../../infra/substrate/events/event-bus.js"
import type { ChatSessionDeps } from "../types.js"
import type { createChatBackground } from "./chat-background.js"

/** A chat's workspace shares the lifetime of its commands, not that of an individual turn.
 * A replacement takes over commands before the old registry closes. A normal exit closes commands before landing. */
export function createChatWorkspace(input: {
  readonly deps: ChatSessionDeps
  readonly emit: EmitFn
  readonly background: ReturnType<typeof createChatBackground>["background"]
  readonly onFailure: (message: string) => void
}) {
  const { deps, emit, background } = input
  const { sessionId } = deps
  let environment: ReturnType<typeof createAgentEnvironment> | undefined
  let opening: Promise<void> | undefined
  async function open() {
    if (deps.headless) return undefined
    if (!environment) {
      environment = createAgentEnvironment({
        sessionId, projectRoot: deps.projectRoot, executionCwd: deps.executionCwd,
        composition: deps.moduleSelection(), reader: deps.infra.projectionReader, commands: () => background.tasks,
        headless: false, continued: false, needsThisComputer: false, publishes: false,
        chat: { onFailure: input.onFailure },
        onNotice: operation => { emit("agent.notice.changed", { sessionId, data: { operation } }) },
        signal: background.signal,
      })
      opening = environment.open?.().catch((error: unknown) => {
        environment?.own?.release("handed_over")
        environment = undefined
        throw new EnvironmentUnavailable(errorMessage(error), { cause: error })
      })
    }
    await opening
    return environment?.current
  }

  return {
    open,
    park: () => environment?.current?.park?.(),
    async adoptHandedOver() { await Promise.all([background.adoptHandedOver(), open()]) },
    async close() {
      const leaving = deps.commandHandover?.handsOver()
      if (leaving) await environment?.end("handed_over")
      await background.close()
      await opening?.catch(() => {})
      if (!leaving) await environment?.end("ended")
    },
  }
}
