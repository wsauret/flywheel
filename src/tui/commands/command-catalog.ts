import { displayWidth, truncateToWidth } from "../terminal/text.js"
import fuzzysort from "fuzzysort"
import { commandAliasHint, searchCommands, searchText } from "../../protocol/settings/setting-catalog.js"
import type { BuiltInCommandContext, BuiltInCommandDefinition, CommandSpec } from "./command-types.js"

export interface CommandOption extends Pick<CommandSpec, "id" | "title" | "aliases"> {
  readonly value: string
  readonly description?: string
  readonly footer?: string
  readonly rightDetail?: string
}

/** Derives presentation data from the built-in definitions. */
export function commandSpecs(definitions: readonly BuiltInCommandDefinition<BuiltInCommandContext>[], inAgent = false): readonly CommandSpec[] {
  return (inAgent ? definitions.filter(definition => !definition.chatOnly) : definitions).map(definition => definition.spec)
}

/** The slash-command menu as select options. Every entry is a built-in
 * command; skills are agent methods and never appear here.
 * Shared by the palette and slash suggestions.
 * Keep the full token list for fuzzy matching, not for display. */
export function commandsToOptions(commands: readonly CommandSpec[]): CommandOption[] {
  return commands.map((c) => ({
    id: c.id,
    aliases: c.aliases,
    title: c.title,
    value: `/${c.id}`,
    description: c.description,
    rightDetail: c.keybinding,
    footer: [c.id, ...(c.aliases ?? [])].map((name) => `/${name}`).join(" "),
  }))
}

/** Search the palette and slash menu by the same task words as Settings.
 * Names and aliases lead (PI-INTERACTION-221). Loose terminal abbreviations follow the ranked matches. */
export function searchCommandOptions(options: readonly CommandOption[], input: string): readonly CommandOption[] {
  const query = searchText(input)
  if (!query) return options
  const searchable = (option: CommandOption) => ({
    option, label: option.title, topic: "", description: [option.description, option.rightDetail].filter(Boolean).join(" "),
    tokens: [option.id, ...(option.aliases ?? [])],
  })
  const matches = new Set(searchCommands(options.map(searchable), input).map(row => row.option))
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
  return [...matches].map(option => {
    if (!option.aliases?.length) return option
    const hint = commandAliasHint(searchable(option), query, name => !!fuzzysort.single(query, name))
    return hint ? { ...option, description: [hint, option.description].filter(Boolean).join(" · ") } : option
  })
}

/** Both command lists keep the command and shortcut whole and cut only the sentence. */
export function commandColumns(option: CommandOption, tokenWidth: number, width: number) {
  const token = option.value.padEnd(tokenWidth)
  const shortcut = option.rightDetail ? `  ${option.rightDetail}` : ""
  const room = width - tokenWidth - 2 - displayWidth(shortcut)
  const sentence = truncateToWidth(option.description ?? "", room, "…")
  const padding = shortcut ? " ".repeat(Math.max(0, room - displayWidth(sentence))) : ""
  return { token, detail: sentence + padding + shortcut }
}
