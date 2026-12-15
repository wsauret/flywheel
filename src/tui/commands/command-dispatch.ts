import type { Accessor } from "solid-js"
import { errorMessage } from "../../infra/diagnostics/error-message.js"
import { Log } from "../../infra/diagnostics/log.js"
import type { RuntimeClient } from "../../protocol/runtime/app-service-types.js"
import type { OffCommandDescriptor } from "../../protocol/commands/command-catalog-protocol-types.js"
import { lostWithLane } from "../../protocol/client/runtime/connection-failures.js"
import { offCommandRefusal } from "../../protocol/client/commands/off-command.js"
import { parseSlashCommand, retiredWorkflowCommandRefusal } from "../../protocol/commands/slash-command.js"
import { routeSlashToken, UNKNOWN_COMMAND_NOTICE, type CommandCatalogReadiness } from "../../protocol/client/commands/slash-route.js"
import { createAcceptanceReporter } from "../context/toast-presenter.js"
import type { ShellServices } from "../hooks/state/shell-state.js"
import type { BuiltInCommandDefinition, CommandSpec } from "./command-types.js"

const usageLog = Log.create({ service: "command-usage" })

export interface CommandDispatchDeps<Context = unknown> {
  definitions: Accessor<readonly BuiltInCommandDefinition<Context>[]>
  context: Context
  showToast: ShellServices["showToast"]
  /** Commands that only a turned-off module provides. Typed exactly, one
   *  answers the shared refusal that names the module, never "Unknown command". */
  offCommands: Accessor<readonly OffCommandDescriptor[]>
  /** Whether the runtime's catalog has arrived: a token no command owns
   *  before then waits for it (`routeSlashToken`). */
  catalog: CommandCatalogReadiness
  /** Identity of the agent view, if any, that owns this input. */
  agentInView?: Accessor<object | undefined>
  /** Called with the resolved token after a command path consumed the input;
   *  feeds the account-global usage ranking. */
  recordUsage?: (token: string) => void
}

export interface CommandDispatch {
  /** Built-in ids and aliases, for slash completion. */
  completableNames(): string[]
  /** Every completable token plus the tokens of commands a turned-off module
   *  provides, which completion never offers but Enter still answers. */
  dispatchableNames(): string[]
  /** Parses and routes "/token arg" text, and resolves once the command
   *  settles. It resolves true only when a command accepted the input. Every
   *  other answer, an unknown token included, has already told the person
   *  why, so the caller only hands the input back. */
  dispatch(text: string): Promise<boolean>
}

/** Records accepted command use. A record still crossing when the terminal
 *  exits, such as the exit command's own, finishes before the runtime client
 *  closes, because that close lets every call in flight finish. A record the
 *  lane loses is not worth a word to anyone; any other failure is recorded
 *  in the diagnostics log, never shown to the person. */
export function createCommandUsageRecorder(appService: Pick<RuntimeClient, "dispatch">): (token: string) => void {
  return (token) => {
    void appService.dispatch({ type: "command_usage.record", name: token }).catch((cause: unknown) => {
      if (!lostWithLane(cause)) usageLog.warn("command usage record failed", { name: token, error: errorMessage(cause) })
    })
  }
}

/** Routes slash input to the built-in command that owns its token. */
export function createCommandDispatch<Context>(deps: CommandDispatchDeps<Context>): CommandDispatch {
  const settle = createAcceptanceReporter(deps.showToast)
  const definitions = () => deps.definitions()
  const specByToken = (): ReadonlyMap<string, CommandSpec> => {
    const specs = new Map<string, CommandSpec>()
    for (const { spec } of definitions()) {
      specs.set(spec.id, spec)
      for (const alias of spec.aliases ?? []) specs.set(alias, spec)
    }
    return specs
  }

  function completableNames(): string[] {
    return definitions().flatMap(({ spec }) => [spec.id, ...(spec.aliases ?? [])])
  }

  function dispatchableNames(): string[] {
    return [...completableNames(), ...deps.offCommands().flatMap((command) => [command.id, ...command.aliases])]
  }

  async function dispatch(text: string): Promise<boolean> {
    const command = parseSlashCommand(text)
    if (command === undefined) {
      deps.showToast({ message: UNKNOWN_COMMAND_NOTICE, variant: "warning" })
      return false
    }
    const { name: token, args } = command
    const origin = deps.agentInView?.()
    const routing = routeSlashToken(deps.catalog, () => {
      if (deps.agentInView?.() !== origin) {
        deps.showToast({ message: "The conversation changed. Try the command again.", variant: "warning" })
        return false
      }
      return routeToken(token, args) ?? undefined
    })
    const settled = routing.kind === "waiting" ? await routing.settled : routing
    if (settled.kind === "routed") return await settled.route
    const refusal = settled.kind === "loading" ? settled.notice : offCommandRefusal(deps.offCommands(), token) ?? retiredWorkflowCommandRefusal(token) ?? UNKNOWN_COMMAND_NOTICE
    deps.showToast({ message: refusal, variant: "warning" })
    return false
  }

  /** Null when no command owns the token. */
  function routeToken(token: string, arg: string | undefined): Promise<boolean> | null {
    const spec = specByToken().get(token)
    const definition = spec && definitions().find((candidate) => candidate.spec.id === spec.id)
    if (!definition) return null
    deps.recordUsage?.(token)
    return settle(async () => await definition.execute(deps.context, arg))
  }

  return { completableNames, dispatchableNames, dispatch }
}
