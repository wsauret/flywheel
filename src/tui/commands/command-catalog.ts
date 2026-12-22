import fuzzysort from "fuzzysort"
import { searchCommands, searchText } from "../../protocol/settings/setting-catalog.js"
import type { BuiltInCommandContext, BuiltInCommandDefinition, CommandSpec } from "./command-types.js"

export interface CommandOption extends Pick<CommandSpec, "id" | "title" | "aliases"> {
  readonly value: string
  readonly description?: string
  readonly footer?: string
}

/** Derives presentation data from the built-in definitions. */
export function commandSpecs(definitions: readonly BuiltInCommandDefinition<BuiltInCommandContext>[], inAgent = false): readonly CommandSpec[] {
  return (inAgent ? definitions.filter(definition => !definition.chatOnly) : definitions).map(definition => definition.spec)
}

/** The slash-command menu as select options. Every entry is a built-in
 * command; skills are agent methods and never appear here.
 * Shared by the palette and slash suggestions.
 * One row per command under its own token (PI-INTERACTION-081): its aliases
 * show beside that token and match a search, so typing an alias finds the
 * command it names. */
export function commandsToOptions(commands: readonly CommandSpec[]): CommandOption[] {
  return commands.map((c) => ({
    id: c.id,
    aliases: c.aliases,
    title: c.title,
    value: `/${c.id}`,
    description: c.keybinding ? `${c.description} (${c.keybinding})` : c.description,
    footer: [c.id, ...(c.aliases ?? [])].map((name) => `/${name}`).join(" "),
  }))
}

/** Search the palette and slash menu by the same task words as Settings.
 * Names and aliases lead (PI-INTERACTION-221). Loose terminal abbreviations follow the ranked matches. */
export function searchCommandOptions(options: readonly CommandOption[], input: string): readonly CommandOption[] {
  const query = searchText(input)
  if (!query) return options
  const rows = options.map(option => ({
    option, label: option.title, topic: "", description: option.description,
    tokens: [option.id, ...(option.aliases ?? [])],
  }))
  const matches = new Set(searchCommands(rows, input).map(row => row.option))
  const fuzzy = fuzzysort.go(query, options, {
    keys: ["footer", "title"],
    limit: 0,
    threshold: 0,
    scoreFn: ([footer, title]) => {
      // SAFETY: fuzzysort yields one result per key, so both keys above are present.
      return Math.max(footer!.score * 2, title!.score)
    },
  })
  for (const match of fuzzy) matches.add(match.obj)
  return [...matches]
}
