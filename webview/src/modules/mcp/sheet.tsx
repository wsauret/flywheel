import { createComputed, createEffect, createSignal, on, onCleanup, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import { mcpClientAction, mcpClientDetail, mcpClientReason, mcpDescriptionLabel, mcpDomain, mcpEnabledAction, mcpProjectEnabledAction, mcpRemovable, mcpRepairAction, mcpScopeDetail, mcpStateLine, MCP_CLAUDE_AI_CONNECTORS, MCP_COMMAND_NAME } from "../../../../src/protocol/modules/mcp.js"
import { useClient } from "../../app/client-context.js"
import { SettingRow, SheetSwitch } from "../../app/sheets/controls.js"
import { Sheet, SheetEmpty, SheetLoading, SheetRow } from "../../app/sheets/sheet.js"
import { sessionLocationOf } from "../../client/session/view-state.js"
import { createMcpMutation } from "./mutation.js"

/** Applied scope and connection state come from the current project's protocol view. */
export function McpSheet() {
  const client = useClient()
  const view = () => client.state().modules[mcpDomain.domain]
  const servers = () => view()?.servers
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
  const controls = new Map<string, HTMLElement>()
  let sheet: HTMLDivElement | undefined
  let focused: string | undefined
  let previous: readonly string[] = []
  const runAction = async (name: string, target: HTMLButtonElement, action: () => Promise<void>) => {
    focused = name
    await action()
    if (lifetime.signal.aborted || focused !== name) return
    const control = target.isConnected ? target : controls.get(name)?.querySelector("button")
    control?.focus({ preventScroll: true })
  }
  createEffect(on(servers, (rows) => {
    const names = rows?.map((row) => row.name) ?? []
    if (focused !== undefined && !names.includes(focused)) {
      const index = previous.indexOf(focused)
      const next = previous.slice(index + 1).find((name) => names.includes(name)) ?? previous.slice(0, index).toReversed().find((name) => names.includes(name)) ?? names[0]
      focused = next
      const element = next === undefined ? sheet?.querySelector<HTMLButtonElement>('button[aria-label="Close"]') : controls.get(next)?.querySelector<HTMLButtonElement>("button")
      element?.focus({ preventScroll: true })
    }
    previous = names
  }))
  const register = (name: string, element: HTMLDivElement) => {
    controls.set(name, element)
    element.addEventListener("focusin", () => { focused = name })
    element.addEventListener("focusout", (event) => { if (event.relatedTarget instanceof Node && sheet?.contains(event.relatedTarget) && !element.contains(event.relatedTarget) && focused === name) focused = undefined })
    onCleanup(() => { if (controls.get(name) === element) controls.delete(name) })
  }
  return (
    <div ref={(element) => { sheet = element }}><Sheet title={MCP_COMMAND_NAME} onClose={client.closeSheet}>
      <Show when={view()} fallback={<SheetLoading />}>{(current) => <>
        <Show when={current().servers.length > 0} fallback={<SheetEmpty>No MCP servers configured.</SheetEmpty>}>
          <Key each={current().servers} by="name">
            {(server) => {
              const [open, setOpen] = createSignal(false)
              const [problem, setProblem] = createSignal<string>()
              const operation = operations((severity, message) => {
                if (severity === "warning" && controls.has(server().name)) setProblem(message)
                else client.report(severity, message)
              })
              const working = () => operation.working(server().name)
              const run = (target: HTMLButtonElement, action: () => Promise<void>) => {
                setProblem(undefined)
                return runAction(server().name, target, action)
              }
              const repair = () => mcpRepairAction(server())
              const facts = () => [mcpScopeDetail(server(), project()), mcpClientDetail(server())].filter(Boolean).join(" · ")
              return <div class="mcp-server" ref={element => register(server().name, element)} aria-busy={working() || undefined}>
                <div class="mcp-summary">
                  <div class="mcp-disclosure">
                    <SheetRow label={server().name} expanded={open()} onClick={() => setOpen(value => !value)}
                      detail={<><span data-state={server().status}>{mcpStateLine(server())}</span>{mcpStateLine(server()) && facts() ? " · " : ""}{facts()}<Show when={(!server().source || repair() || open()) && mcpClientReason(server())}>{reason => <><br />{reason()}</>}</Show></>} />
                    <span class="sheet-row-detail" role="status">{operation.sending(server().name) ? "Working…" : ""}</span>
                  </div>
                  <Show when={repair()}>{action => <button class="secondary" disabled={working()} onClick={event => { void run(event.currentTarget, () => action().kind === "authenticate" ? operation.authenticate(server()) : operation.reconnect(server())) }}>{action().label}</button>}</Show>
                </div>
                <Show when={problem()}>{message => <div class="sheet-row-problem" role="alert">{message()}</div>}</Show>
                <Show when={open()}>
                  <Show when={server().description}>{description => <div class="sheet-row-detail">{description()}</div>}</Show>
                  <div class="sheet-row-actions">
                    <button class="secondary" disabled={working()} onClick={(event) => { void run(event.currentTarget, () => operation.enabled(server(), mcpEnabledAction(server(), project()))) }}>{mcpEnabledAction(server(), project()).label}</button>
                    <Show when={mcpProjectEnabledAction(server(), project())}>{(action) => <button class="secondary" disabled={working()} onClick={(event) => { void run(event.currentTarget, () => operation.enabled(server(), action())) }}>{action().label}</button>}</Show>
                    <Show when={mcpClientAction(server())}>{(action) => <button class="secondary" disabled={working()} onClick={(event) => { void run(event.currentTarget, () => operation.client(server(), action())) }}>{action().label}</button>}</Show>
                    <Show when={mcpDescriptionLabel(server())}>{(label) => <button class="secondary" disabled={working()} onClick={(event) => { void run(event.currentTarget, () => operation.describe(server())) }}>{label()}</button>}</Show>
                    <Show when={mcpRemovable(server())}><button class="ghost-text" disabled={working()} onClick={(event) => { void run(event.currentTarget, () => operation.remove(server())) }}>Remove</button></Show>
                  </div>
                </Show>
              </div>
            }}
          </Key>
        </Show>
        <SettingRow label={MCP_CLAUDE_AI_CONNECTORS.label} detail={MCP_CLAUDE_AI_CONNECTORS.description}>
          <SheetSwitch on={current().claudeAiConnectors} label={MCP_CLAUDE_AI_CONNECTORS.label} working={connectors.claudeAiConnectorsWorking()} onChange={(enabled) => { void connectors.claudeAiConnectors(enabled) }} />
        </SettingRow>
      </>}</Show>
    </Sheet></div>
  )
}
