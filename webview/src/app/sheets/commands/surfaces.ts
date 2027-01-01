import { shownOf } from "../../../../../src/protocol/runtime/reading.js"
import type { BuiltInCommandDescriptor, CommandReading as CommandReadingKind, CommandSurfaceTarget, KernelSurface, SurfacePlace, TerminalSurface } from "../../../../../src/protocol/commands/command-catalog-protocol-types.js"
import type { SurfaceOpening } from "../../../../../src/protocol/client/commands/surface-presentation.js"
import { commandMenuGroups } from "../../../../../src/protocol/client/commands/command-menu.js"
import { agentsHeader, backgroundRows, runningCommandCount } from "../../../../../src/protocol/client/work/background-index.js"
import { contextGaugeCopy } from "../../../../../src/protocol/client/chat/context-compaction.js"
import { isClientSheetId, type ClientSheetId } from "../../../../../src/protocol/client/host/host-contract.js"
import { describeUpdateStatus } from "../../../../../src/protocol/client/runtime/copy/update-status-copy.js"
import { chatOnlyCommandNotice, UNKNOWN_COMMAND_NOTICE } from "../../../../../src/protocol/client/commands/slash-route.js"
import { summaryOf } from "../../../client/session/view-state.js"
import { handlerRefusal, type CommandRoute } from "../../../client/commands/command-choices.js"
import { agentsOverviewSections } from "../../../web-module.js"
import type { ClientContextValue } from "../../client-context.js"
import { DoctorSheet } from "../doctor-sheet.js"
import { openFont, openTheme } from "../settings/appearance.js"
import { openHeaderEditor } from "../settings/header-editor.js"
import { requestServiceRestart } from "../workspace/service-restart.js"
import { copyAnswer } from "./answer-copy.js"

/** One place this client opens for a command, by the surface id the command
 *  catalog names (ARCH-PROTOCOL-037). Every command menu entry that opens a
 *  surface, the typed slash token, and an editor palette command land here. */
export interface WebSurface {
  readonly open: (opening?: SurfaceOpening) => void
  /** Opening performs an action rather than navigating to a view. */
  readonly action?: boolean
  /** A reason the command cannot act on the current selection. */
  readonly refusal?: (argument?: string) => string | undefined
  /** The current reading a command menu shows beside an entry that opens this surface. */
  readonly value?: (target?: CommandSurfaceTarget) => string | undefined
  /** Whether a command menu lists an entry that opens this surface now. Absent means always. */
  readonly listed?: () => boolean
}

/** Every web host provides every kernel surface that is not the terminal's alone. */
type WebKernelSurface = Exclude<KernelSurface, TerminalSurface>
type KernelSurfaceTable = { readonly [Surface in WebKernelSurface]: WebSurface }

/** The sheet of each place inside Settings that a command opens at. */
const SETTINGS_PLACES = { authentication: "providers" } as const satisfies { readonly [Place in SurfacePlace]: ClientSheetId }

function kernelSurfaces(client: ClientContextValue): KernelSurfaceTable {
  const sheet = (id: ClientSheetId): WebSurface => ({ open: () => client.openSheet(id) })
  const newChat: WebSurface = { action: true, open: () => client.actions.newSession() }
  /** The agents that work, else the commands that run. */
  const underway = () => {
    const { backgroundIndex } = client.state()
    const working = agentsHeader(backgroundIndex)?.working ?? 0
    const running = runningCommandCount(backgroundIndex)
    return working > 0 ? `${working} working` : running > 0 ? `${running} running` : undefined
  }
  const closeRefusal = () => {
    const state = client.state()
    if (state.sessionId === undefined) return "No session is open"
    const kind = summaryOf(state, state.sessionId)?.kind
    return kind === "subagent" || kind === "workflow-agent" ? chatOnlyCommandNotice("close", kind) : undefined
  }
  return {
    background: {
      open: () => client.openSheet("background"),
      listed: () => {
        const { backgroundIndex, pendingQuestion } = client.state()
        return backgroundRows(backgroundIndex).length > 0 || agentsHeader(backgroundIndex, undefined, pendingQuestion !== undefined) !== undefined || agentsOverviewSections(client.modules, client.state).length > 0
      },
      value: underway,
    },
    models: {
      open: (opening) => client.openSheet(opening?.target?.kind === "transcript-in-view" ? "model" : "models"),
      value: (target) => (target?.kind === "transcript-in-view" ? shownOf(client.state().seat)?.seatEffort : undefined),
    },
    "provider-models": sheet("provider-models"),
    settings: { open: (opening) => client.openSheet(opening?.target?.kind === "place" ? SETTINGS_PLACES[opening.target.place] : "settings") },
    // The argument names a profile to switch to, as in the terminal.
    "auth-profiles": {
      open: (opening) => client.openSheet("profiles", opening?.argument?.trim()
        ? { kind: "switch-profile", name: opening.argument }
        : { kind: "pick-profile" }),
    },
    status: { open: () => client.openSheet("status"), value: () => describeUpdateStatus(client.state().update?.status) },
    doctor: { open: () => client.openLocalSheet(DoctorSheet) },
    "keyboard-shortcuts": sheet("shortcuts"),
    commands: sheet("commands"),
    "new-chat": newChat,
    clear: newChat,
    theme: { open: () => openTheme(client) },
    header: { open: () => openHeaderEditor(client) },
    font: { open: async opening => {
      if (!await openFont(client, opening?.argument)) opening?.onRefused?.()
    } },
    restart: { open: async opening => {
      if (!await requestServiceRestart(client)) opening?.onRefused?.()
    } },
    exit: { open: () => client.exit() },
    sessions: { open: () => client.openSheet("sessions"), value: () => `${client.state().sessions.length}` },
    resume: { action: true, open: () => client.actions.resume() },
    "attach-files": { action: true, open: () => client.pickFiles() },
    find: { open: (opening) => client.openFind(opening?.argument) },
    copy: { action: true, open: (opening) => { void copyAnswer(client, opening?.argument) }, listed: () => client.state().sessionId !== undefined },
    // Close session acts on the session in front only, so a pane with no session
    // lists none, and an agent's view refuses it as a chat-only command.
    "close-chat": {
      action: true,
      refusal: closeRefusal,
      open: () => {
        const reason = closeRefusal()
        const id = client.state().sessionId
        if (reason) client.report("warning", reason)
        else if (id !== undefined) client.actions.closeSession(id)
      },
      listed: () => client.state().sessionId !== undefined,
    },
  }
}

/** The reading a command menu shows beside a command's entry. */
interface CommandReading {
  readonly text: string
  /** True while the reading waits on the runtime. */
  readonly busy?: boolean
}

/** This client's reading for each reading a command descriptor can name
 *  (ARCH-PROTOCOL-037: keyed by reading, never by command id). */
const COMMAND_READINGS = {
  "context-window": (client) => {
    const budget = client.state().budget
    if (budget === undefined) return undefined
    if (budget.totalsLoading) return { text: "totals loading", busy: true }
    return { text: `${contextGaugeCopy(budget).percentUsed}${budget.totalsUpdating ? " · updating" : ""}` }
  },
} satisfies { readonly [K in CommandReadingKind]: (client: ClientContextValue) => CommandReading | undefined }

/** The current reading beside the entry of `command`, if it has one. */
export function commandReading(client: ClientContextValue, command: BuiltInCommandDescriptor): CommandReading | undefined {
  if (command.opens === undefined) return command.reading === undefined ? undefined : COMMAND_READINGS[command.reading](client)
  const text = client.surface(command.opens)?.value?.(command.target)
  return text === undefined ? undefined : { text }
}

/** The published commands in command-menu order, without a command whose
 *  surface this host has no place for. The command menu and the Commands
 *  sheet both list these. */
export function offeredCommandGroups(client: ClientContextValue) {
  const offered = (command: BuiltInCommandDescriptor) => command.opens === undefined || client.surface(command.opens) !== undefined
  const { top, chat, more, rest } = commandMenuGroups(client.state().builtInCommands)
  return { top: top.filter(offered), chat: chat.filter(offered), more: more.filter(offered), rest: rest.filter(offered) }
}

/** Why the command the catalog lists does not run in the view
 *  in front, if it does not, for a typed token and a command menu row alike
 *  (PI-INTERACTION-081). A surface this host has no place for is no command
 *  here. In an agent's view, a command opens its surface for that agent, and
 *  one that acts on a chat is refused under the command's own token, as the
 *  terminal names it. */
export function commandRefusal(client: ClientContextValue, command: CommandRoute, argument?: string): string | undefined {
  if (command.opens !== undefined) {
    const surface = client.surface(command.opens)
    return surface === undefined ? UNKNOWN_COMMAND_NOTICE : surface.refusal?.(argument)
  }
  const state = client.state()
  return handlerRefusal(command, summaryOf(state, state.sessionId))
}

/** Resolves a surface id to this client's place for it: a kernel surface,
 *  a surface a registered module opens (`modules`), or one of the client's
 *  own sheets by its id. Undefined when this client has no such place. */
export function createWebSurfaces(client: () => ClientContextValue, modules: ReadonlyMap<string, WebSurface>): (id: string) => WebSurface | undefined {
  let kernel: KernelSurfaceTable | undefined
  const isKernel = (table: KernelSurfaceTable, id: string): id is WebKernelSurface => Object.hasOwn(table, id)
  return (id) => {
    kernel ??= kernelSurfaces(client())
    if (isKernel(kernel, id)) return kernel[id]
    const module = modules.get(id)
    if (module !== undefined) return module
    return isClientSheetId(id) ? { open: () => client().openSheet(id) } : undefined
  }
}
