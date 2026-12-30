import { createComputed, createSignal, onCleanup, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import { mcpClientAction, mcpClientDetail, mcpClientReason, mcpDescriptionLabel, mcpDomain, mcpEnabledAction, mcpProjectEnabledAction, mcpRemovable, mcpRepairAction, mcpScopeDetail, mcpStateLine, MCP_CLAUDE_AI_CONNECTORS, MCP_COMMAND_NAME } from "../../../../src/protocol/modules/mcp.js"
import { useClient } from "../../app/client-context.js"
import { SettingRow, SheetSwitch } from "../../app/sheets/controls.js"
import { ModuleView } from "../../app/sheets/modules/module-view.js"
import { Sheet, SheetEmpty, SheetRow } from "../../app/sheets/sheet.js"
import { sessionLocationOf } from "../../client/session/view-state.js"
import { createMcpMutation } from "./mutation.js"

/** Applied scope and connection state come from the current project's protocol view. */
export function McpSheet() {
  const client = useClient()
  const view = () => client.state().modules[mcpDomain.domain]
  const project = () => sessionLocationOf(client.state(), client.stack?.placement()?.project).project ?? "this project"
  const projectRoot = client.state().projectRoot
  const lifetime = new AbortController()
  const active = () => client.state().projectRoot === projectRoot && client.state().settings?.moduleIds.includes("mcp") !== false
  const cancel = () => lifetime.abort()
  client.signal.addEventListener("abort", cancel, { once: true })
  onCleanup(() => { cancel(); client.signal.removeEventListener("abort", cancel) })
  createComputed(() => { if (client.signal.aborted || !active()) cancel() })
  const operations = (report: typeof client.report) => createMcpMutation({ actions: client.actions, dispatch: (mutation) => client.connection.dispatch(mutation), confirm: client.confirm, prompt: client.prompt, report, project }, active, lifetime.signal)
  const connectors = operations(client.report)
  return (
    <Sheet title={MCP_COMMAND_NAME} onClose={client.closeSheet}>
      <ModuleView of={view()}>{(current) => <>
        <Show when={current().servers.length > 0} fallback={<SheetEmpty>No MCP servers configured.</SheetEmpty>}>
          <Key each={current().servers} by="name">
            {(server) => {
              const [open, setOpen] = createSignal(false)
              const [problem, setProblem] = createSignal<string>()
              let resident = true
              onCleanup(() => { resident = false })
              const operation = operations((severity, message) => {
                if (severity === "warning" && resident) setProblem(message)
                else client.report(severity, message)
              })
              const working = () => operation.working(server().name)
              // A working control keeps its focus, so it refuses a press instead of leaving the keyboard's order.
              const run = (action: () => Promise<void>) => {
                if (working()) return
                setProblem(undefined)
                void action()
              }
              const repair = () => mcpRepairAction(server())
              const facts = () => [mcpScopeDetail(server(), project()), mcpClientDetail(server())].filter(Boolean).join(" · ")
              return <div class="mcp-server" aria-busy={working() || undefined}>
                <div class="mcp-summary">
                  <div class="mcp-disclosure">
                    <SheetRow label={server().name} expanded={open()} onClick={() => setOpen(value => !value)}
                      detail={<><span data-state={server().status}>{mcpStateLine(server())}</span>{mcpStateLine(server()) && facts() ? " · " : ""}{facts()}<Show when={(!server().source || repair() || open()) && mcpClientReason(server())}>{reason => <><br />{reason()}</>}</Show></>} />
                    <span class="sheet-row-detail" role="status">{operation.sending(server().name) ? "Working…" : ""}</span>
                  </div>
                  <Show when={repair()}>{action => <button class="secondary" aria-disabled={working() || undefined} onClick={() => { run(() => action().kind === "authenticate" ? operation.authenticate(server()) : operation.reconnect(server())) }}>{action().label}</button>}</Show>
                </div>
                <Show when={problem()}>{message => <div class="sheet-row-problem" role="alert">{message()}</div>}</Show>
                <Show when={open()}>
                  <Show when={server().description}>{description => <div class="sheet-row-detail">{description()}</div>}</Show>
                  <div class="sheet-row-actions">
                    <button class="secondary" aria-disabled={working() || undefined} onClick={() => { run(() => operation.enabled(server(), mcpEnabledAction(server(), project()))) }}>{mcpEnabledAction(server(), project()).label}</button>
                    <Show when={mcpProjectEnabledAction(server(), project())}>{(action) => <button class="secondary" aria-disabled={working() || undefined} onClick={() => { run(() => operation.enabled(server(), action())) }}>{action().label}</button>}</Show>
                    <Show when={mcpClientAction(server())}>{(action) => <button class="secondary" aria-disabled={working() || undefined} onClick={() => { run(() => operation.client(server(), action())) }}>{action().label}</button>}</Show>
                    <Show when={mcpDescriptionLabel(server())}>{(label) => <button class="secondary" aria-disabled={working() || undefined} onClick={() => { run(() => operation.describe(server())) }}>{label()}</button>}</Show>
                    <Show when={mcpRemovable(server())}><button class="ghost-text" aria-disabled={working() || undefined} onClick={() => { run(() => operation.remove(server())) }}>Remove</button></Show>
                  </div>
                </Show>
              </div>
            }}
          </Key>
        </Show>
        <SettingRow label={MCP_CLAUDE_AI_CONNECTORS.label} detail={MCP_CLAUDE_AI_CONNECTORS.description}>
          <SheetSwitch on={current().claudeAiConnectors} label={MCP_CLAUDE_AI_CONNECTORS.label} working={connectors.claudeAiConnectorsWorking()} onChange={(enabled) => { void connectors.claudeAiConnectors(enabled) }} />
        </SettingRow>
      </>}</ModuleView>
    </Sheet>
  )
}
