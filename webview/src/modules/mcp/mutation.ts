import { createSignal } from "solid-js"
import type { FrontendMutation, MutationResult } from "../../../../src/protocol/runtime/app-service-types.js"
import { MCP_DESCRIPTION_FIELD, mcpDescriptionProblem, mcpRemovalConfirmation, type McpClientAction, type McpEnabledAction, type McpStatusRow } from "../../../../src/protocol/modules/mcp.js"
import type { ConfirmRequest, PromptRequest } from "../../app/client-context.js"
import type { ClientActions } from "../../client/actions.js"
import { actionKey } from "../../client/action-key.js"
import { describeFailure } from "../../client/format/failure-message.js"

type McpMutation = Extract<FrontendMutation, { readonly type: `mcp.${string}` }>
interface McpMutationClient {
  readonly actions: Pick<ClientActions, "run" | "working">
  readonly dispatch: (mutation: McpMutation) => Promise<MutationResult<McpMutation>>
  readonly confirm: (request: ConfirmRequest, signal: AbortSignal) => Promise<boolean>
  readonly prompt: (request: PromptRequest, signal: AbortSignal) => Promise<string | undefined>
  /** The name of the project that a reviewed removal applies to. */
  readonly project: () => string
  readonly report: (severity: "info" | "warning", message: string) => void
}

/** Owns reviewed actions for one sheet lifetime. State changes arrive only through protocol publications. */
export function createMcpMutation(client: McpMutationClient, active: () => boolean, signal: AbortSignal) {
  const admitted = () => !signal.aborted && active()
  const serverKey = (name: string) => actionKey("mcp.server", name)
  const connectorsKey = actionKey("mcp.claudeAiConnectors")
  /** Runs one action under its key. An action that asks the person first gives its mutation from the answer, or nothing
   *  when they decline, and holds the key while it asks. */
  const [asking, setAsking] = createSignal<string | undefined>()
  const run = async (key: string, action: McpMutation | (() => Promise<McpMutation | undefined>)): Promise<void> => {
    if (!admitted()) return
    await client.actions.run(key, async () => {
      let mutation: McpMutation | undefined
      try {
        // One question is open at a time, because the dialog is modal.
        if (typeof action === "function") setAsking(key)
        mutation = typeof action === "function" ? await action() : action
      } catch {
        return
      } finally {
        setAsking(undefined)
      }
      if (mutation === undefined || !admitted()) return
      try {
        await dispatch(mutation)
      } catch (cause) {
        if (admitted()) client.report("warning", cause instanceof Error ? cause.message : describeFailure(cause))
      }
    })
  }
  /** Sends one action and says what came of it. Rejects with the words for the person when it was refused or lost. */
  async function dispatch(mutation: McpMutation): Promise<void> {
    const result = await client.dispatch(mutation).catch((cause: unknown) => {
      throw new Error("Flywheel could not complete the MCP action. Check the server status and try again.", { cause })
    })
    if (!result.ok) throw new Error(result.error)
    if (!admitted()) return
    if ("warning" in result && result.warning !== undefined) client.report("warning", result.warning)
    else if (mutation.type === "mcp.authenticate") client.report("info", `${mutation.server} authenticated.`)
    else if (mutation.type === "mcp.reconnect") client.report("info", `${mutation.server} connected.`)
  }
  return {
    working: (name: string) => client.actions.working(serverKey(name)),
    /** True while the change of this server is on its way, and not while the person still answers its question. */
    sending: (name: string) => client.actions.working(serverKey(name)) && asking() !== serverKey(name),
    claudeAiConnectorsWorking: () => client.actions.working(connectorsKey),
    claudeAiConnectors: (enabled: boolean) => run(connectorsKey, { type: "mcp.setClaudeAiConnectors", enabled }),
    authenticate: (row: McpStatusRow) => run(serverKey(row.name), { type: "mcp.authenticate", server: row.name }),
    reconnect: (row: McpStatusRow) => run(serverKey(row.name), { type: "mcp.reconnect", server: row.name }),
    enabled: (row: McpStatusRow, action: McpEnabledAction) => run(serverKey(row.name), { type: "mcp.setEnabled", server: row.name, scope: action.scope, enabled: action.enabled, expected: row.expected }),
    client: (row: McpStatusRow, action: McpClientAction) => run(serverKey(row.name), { type: "mcp.setClient", server: row.name, scope: row.definitionScope, client: action.client, expected: row.expected }),
    describe: (row: McpStatusRow) => run(serverKey(row.name), async () => {
      const key = serverKey(row.name)
      /** The save that a cancelled dialog leaves behind, which keeps the server's other actions waiting. */
      let saving: Promise<void> | undefined
      await client.prompt({
        title: `${MCP_DESCRIPTION_FIELD.title}: ${row.name}`, detail: MCP_DESCRIPTION_FIELD.detail, initialValue: row.description ?? "", confirmLabel: "Save", validate: mcpDescriptionProblem,
        submit(text) {
          const description = text.trim()
          if (!admitted() || description === (row.description ?? "")) return Promise.resolve()
          setAsking(undefined)
          saving = dispatch({ type: "mcp.setDescription", server: row.name, description, expected: row.expected }).finally(() => { setAsking(key) })
          return saving
        },
      }, signal)
      await saving?.catch(() => {})
      return undefined
    }),
    remove: (row: McpStatusRow) => run(serverKey(row.name), async () => {
      const { title, message, confirmLabel } = mcpRemovalConfirmation(row, client.project())
      const confirmed = await client.confirm({ title, detail: message, confirmLabel, destructive: true }, signal)
      return confirmed ? { type: "mcp.remove", server: row.name, scope: row.definitionScope, expected: row.expected } : undefined
    }),
  }
}
