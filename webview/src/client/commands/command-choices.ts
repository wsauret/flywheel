import { commandAliasHint } from "../../../../src/protocol/settings/setting-catalog.js"
import type { BuiltInCommandDescriptor, OffCommandDescriptor, RuntimeCommandCatalog } from "../../../../src/protocol/commands/command-catalog-protocol-types.js"
import { chatOnlyCommandNotice, type CommandCatalogReadiness } from "../../../../src/protocol/client/commands/slash-route.js"
import { sessionControls } from "../../../../src/protocol/client/work/session-controls.js"
import type { SessionRow } from "../../../../src/protocol/runtime/app-service-types.js"

export type CommandRoute = Pick<BuiltInCommandDescriptor, "id" | "opens" | "target">

/** The panel, typed commands and runtime dispatch use the same agent admission rule. */
export function handlerRefusal(command: CommandRoute, row: Pick<SessionRow, "kind" | "admittedActions"> | undefined): string | undefined {
  if (row?.kind !== "subagent" && row?.kind !== "workflow-agent") return undefined
  if (command.opens !== undefined || command.target?.kind !== "transcript-in-view") return chatOnlyCommandNotice(command.id, row.kind)
  return sessionControls(row).message ? undefined : "This agent is read-only"
}

/** This client's copy of the runtime's command catalog. */
export interface CommandRoster extends CommandCatalogReadiness {
  /** The built-in commands the runtime publishes, which a command menu renders whole. */
  readonly builtInCommands: readonly BuiltInCommandDescriptor[]
  /** Commands that only a turned-off module provides. No list offers them;
   *  they exist so a person who types one hears which module is off. */
  readonly offCommands: readonly OffCommandDescriptor[]
  /** The built-in a slash token names, by id or alias, with the catalog
   *  revision an invocation of it echoes, and the surface it opens, at its
   *  target, when the runtime publishes that as its whole effect. */
  builtIn(name: string): (CommandRoute & { readonly revision: number }) | undefined
  accept(published: RuntimeCommandCatalog): void
}

/** Starts empty and takes each catalog the runtime publishes whole. */
export function createCommandRoster(): CommandRoster {
  let catalog: RuntimeCommandCatalog | undefined
  const arrival = Promise.withResolvers<void>()
  return {
    known: () => catalog !== undefined,
    arrived: arrival.promise,
    get offCommands() { return catalog?.offCommands ?? [] },
    get builtInCommands() { return catalog?.builtInCommands ?? [] },
    builtIn(name) {
      const token = name.toLowerCase()
      const command = catalog?.builtInCommands.find((candidate) => candidate.id === token || candidate.aliases.includes(token))
      if (catalog === undefined || command === undefined) return undefined
      return { id: command.id, revision: catalog.revision, ...(command.opens === undefined ? {} : { opens: command.opens }), ...(command.target === undefined ? {} : { target: command.target }) }
    },
    accept(published) {
      catalog = published
      arrival.resolve()
    },
  }
}

/** The headings of the command menu's three command groups, which the
 *  command panel and the Commands sheet share. */
export const COMMAND_MENU_SECTIONS = { top: "Common", chat: "Session", rest: "More" } as const

/** How the bare panel describes the `commands` it is not showing: "Type to
 *  search 8 commands", and nothing at all for an empty list. */
export function catalogSummary(commands: readonly BuiltInCommandDescriptor[]): string | undefined {
  const n = commands.length
  return n === 0 ? undefined : `Type to search ${n} ${n === 1 ? "command" : "commands"}`
}

/** A matched command only needs its alias when the same search misses without it. */
export function commandDetail(row: Parameters<typeof commandAliasHint>[0], input: string): string | undefined {
  const hint = commandAliasHint(row, input)
  return hint ? [row.description, hint].filter(Boolean).join(" · ") : row.description
}
