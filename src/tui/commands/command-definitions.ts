import { errorMessage } from "../../infra/diagnostics/error-message.js"
import { fontInstallSummary, fontStatusSummary, getFontStatus, installBundledFont } from "../../infra/environment/font-installer.js"
import { ownedCommandRunner } from "../../infra/owned-command.js"
import { restartAttached, type TerminalAttach } from "../terminal-attach.js"
import { STARTUP_COMMANDS } from "../../protocol/commands/command-names.js"
import type { Keymap } from "../terminal/keymap/keymap.js"
import type { BuiltInCommandContext, BuiltInCommandDefinition, FontCommandContext } from "./command-types.js"
import type { BuiltInCommandDescriptor } from "../../protocol/commands/command-catalog-protocol-types.js"
import { bindRuntimeCommandDefinitions } from "./runtime-command-bindings.js"
import { commandMenuGroups } from "../../protocol/client/commands/command-menu.js"

export async function handleFontCommand(context: FontCommandContext, action: string | undefined): Promise<void> {
  const operation = (action ?? "status").toLowerCase()
  switch (operation) {
    case "status":
      context.showToast({ message: fontStatusSummary(getFontStatus(context.directories)), variant: "info", duration: 5000 })
      return
    case "install": {
      const result = await installBundledFont(context.directories, { run: ownedCommandRunner(context.launcher) })
      context.showToast({ message: fontInstallSummary(result), variant: "success", duration: 6000 })
      return
    }
    case "dismiss":
    case "reset": {
      const view = context.runtimeConfig.view()
      if (!view) {
        context.showToast({ message: "Font tip update failed: Configuration is still loading.", variant: "error" })
        return
      }
      const desired = operation === "dismiss"
      const result = await context.runtimeConfig.mutate({
        type: "config.mutate",
        setting: { id: "fontTipDismissed", expected: { kind: "value", value: view.values.fontTipDismissed }, desired },
      })
      if (result.kind !== "committed" && result.kind !== "committed-with-durability-warning" && result.kind !== "committed-with-degraded-application") {
        context.showToast({ message: `Font tip update failed: ${result.message}`, variant: "error" })
        return
      }
      context.showToast({ message: desired ? "Font tip dismissed" : "Font tip reset", variant: "success" })
      return
    }
    default:
      context.showToast({ message: "Usage: /font status|install|dismiss|reset", variant: "warning" })
  }
}

/** Hand off to the replacement terminal, or report the refusal through the surface router. */
export async function restartTerminal(attach: TerminalAttach, showToast: BuiltInCommandContext["showToast"]): Promise<never> {
  // The drain can outlast any timed toast; the successor's first frame or the error toast replaces it.
  showToast({ message: "Restarting Flywheel", variant: "info", duration: 0 })
  try {
    return await restartAttached(attach)
  } catch (cause) {
    throw new Error(`Flywheel could not restart: ${errorMessage(cause)}`, { cause })
  }
}

/** Bind only the published roster, or the startup surfaces before the first publication. */
export function buildCommandDefinitions(
  chordFor: Keymap["chordFor"],
  builtInCommands: readonly BuiltInCommandDescriptor[] = [],
  foregroundModuleSurfaces?: ReadonlySet<string>,
): readonly BuiltInCommandDefinition<BuiltInCommandContext>[] {
  const { top, chat, more, rest } = commandMenuGroups(builtInCommands.length ? builtInCommands : STARTUP_COMMANDS)
  return bindRuntimeCommandDefinitions([...top, ...chat, ...more, ...rest], chordFor, foregroundModuleSurfaces)
}
