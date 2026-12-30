import { createSignal, For, onCleanup, Show } from "solid-js"
import { newerOf } from "../../../../../src/protocol/runtime/reading.js"
import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"
import type { RuntimeConfigMutation } from "../../../../../src/protocol/settings/runtime-config-protocol-types.js"
import { namedTheme, THEME_NAMES } from "../../../../../src/protocol/settings/themes.js"
import { actionKey } from "../../../client/action-key.js"
import { createReading } from "../../../client/reading/create-reading.js"
import { describeFailure } from "../../../client/format/failure-message.js"
import type { ClientContextValue } from "../../client-context.js"
import { ReadingView, Sheet, SheetRow } from "../sheet.js"

type Setting = Extract<RuntimeConfigMutation, { target?: { kind: "workspace" } }>["setting"]

// The workspace config patch, not the selection, changes the palette and tip state.
function save(client: ClientContextValue, setting: Extract<Setting, { id: "theme" | "fontTipDismissed" }>) {
  const key = actionKey("setting", setting.id)
  return client.actions.runInOrder(key, actionKey("setting", setting.id, String(setting.desired)), async () => {
    const result = await client.connection.dispatch({ type: "config.mutate", setting })
    if (result.kind === "committed") {
      if (setting.id === "fontTipDismissed") client.report("info", setting.desired ? "Font tip dismissed" : "Font tip reset")
    } else if (result.kind === "committed-with-durability-warning") client.report("warning", result.warning)
    else if (result.kind === "committed-with-degraded-application") client.report("warning", [...result.errors, result.durabilityWarning].join(" ").trim())
    else if (setting.id === "theme") client.report("warning", result.message)
    else throw new Error(result.message)
  }, setting.id === "theme" ? undefined : cause => client.report("warning", describeFailure(cause)))
}

/** Open the account theme picker. A choice saves immediately and keeps the picker open. */
export function openTheme(client: ClientContextValue): void {
  client.openLocalSheet(() => {
    const [query, setQuery] = createSignal("")
    const settings = () => client.state().settings
    const current = () => namedTheme(settings()?.theme) ?? "system"
    const choose = (desired: string) => {
      const previous = settings()
      if (!previous || previous.theme === desired) return
      const value = previous.theme
      save(client, { id: "theme", expected: value === undefined ? { kind: "absent" } : { kind: "value", value }, desired })
    }
    const matches = () => THEME_NAMES.filter(name => name.includes(query().trim().toLowerCase()))
    return <Sheet title={KERNEL_COMMAND_NAMES.theme} fill onClose={client.closeSheet}
      search={<input class="sheet-search" type="search" aria-label="Search themes" placeholder="Search themes" onInput={event => setQuery(event.currentTarget.value)} />}
    >
      <Show when={matches().length === 0}><div class="sheet-section">No matching themes</div></Show>
      <For each={matches()}>{name =>
        <SheetRow label={name} value={settings() && name === current() ? "Current" : undefined}
          detail={name === "system" ? "Use this device's colors." : undefined}
          working={client.actions.working(actionKey("setting", "theme", name))}
          disabled={!settings() || client.actions.working(actionKey("setting", "theme"))}
          rowRef={element => { if (name === current()) element.dataset.autofocus = "" }}
          onClick={() => choose(name)} />
      }</For>
    </Sheet>
  })
}

const installKey = actionKey("setting", "font.install")
const target = "the computer serving Flywheel"

function install(client: ClientContextValue, question = client.signal, refresh?: () => void) {
  return client.actions.run(installKey, async () => {
    if (!await client.confirm({
      title: "Install Monaspace Argon?", detail: `This installs the bundled terminal font on ${target}.`,
      confirmLabel: "Install", cancelByDefault: true,
    }, question)) return
    client.signal.throwIfAborted()
    const result = await client.connection.dispatch({ type: "font.install" })
    if (!result.ok) throw new Error(result.error)
    client.report("info", result.message)
    if (!question.aborted) refresh?.()
  }, cause => client.report("warning", describeFailure(cause)))
}

function setTipDismissed(client: ClientContextValue, desired: boolean) {
  const settings = client.state().settings
  if (!settings) {
    client.report("warning", "Configuration is still loading. Try again in a moment.")
    return false
  }
  return save(client, { id: "fontTipDismissed", expected: { kind: "value", value: settings.fontTipDismissed }, desired })
}

/** Open the terminal font status or act on one argument. Only a refusal returns false. */
export async function openFont(client: ClientContextValue, argument?: string): Promise<boolean> {
  switch (argument?.trim().toLowerCase() || "status") {
    case "install": return install(client)
    case "dismiss": return setTipDismissed(client, true)
    case "reset": return setTipDismissed(client, false)
    case "status": break
    default:
      client.report("warning", "Usage: /font status|install|dismiss|reset")
      return false
  }
  client.openLocalSheet(() => {
    const font = createReading(client.connection, () => ({ key: "font", read: () => client.connection.query({ type: "fontStatus" }) }))
    const question = new AbortController()
    onCleanup(() => question.abort())
    const settings = () => client.state().settings
    const refresh = () => { void font.refresh() }
    return <Sheet title={KERNEL_COMMAND_NAMES.font} fill="compact" onClose={client.closeSheet}>
      <SheetRow label="Monaspace Argon" detail={`Terminal font on ${target}.`} />
      <ReadingView of={font.held()} what="the font status" onRetry={refresh}>{(status) => {
        const checking = () => newerOf(font.held())?.kind === "reading"
        return <>
          <SheetRow label="Check status" detail={status().message} working={checking()} disabled={checking()} onClick={refresh} />
          {/* An install can make the status on screen out of date, so only the answer of the newest check allows one. */}
          <SheetRow label="Install Monaspace Argon" working={client.actions.working(installKey)}
            disabled={newerOf(font.held()) !== undefined || !status().installable || status().installed}
            onClick={() => install(client, question.signal, refresh)} />
        </>
      }}</ReadingView>
      <SheetRow label={settings()?.fontTipDismissed ? "Reset terminal font tip" : "Dismiss terminal font tip"}
        disabled={!settings() || client.actions.working(actionKey("setting", "fontTipDismissed"))}
        onClick={() => setTipDismissed(client, !settings()?.fontTipDismissed)} />
    </Sheet>
  })
  return true
}
