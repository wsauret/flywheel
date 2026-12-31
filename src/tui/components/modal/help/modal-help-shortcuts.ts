import { DEFAULT_BINDINGS, type Keymap } from "../../../terminal/keymap/keymap.js"
import { TEXT_ENTRY_KEY_BINDINGS, type TextEntryAction } from "../../../terminal/keymap/text-entry.js"
import { PROJECTS_VIEW_KEYS } from "../../../terminal/keymap/projects-view-keys.js"
import { SESSION_LIST_KEYS, SESSION_ROW_KEYS, type SessionListKey } from "../../../terminal/keymap/session-list-keys.js"
import { KERNEL_COMMAND_NAMES } from "../../../../protocol/commands/command-names.js"

export const HELP_SHORTCUT_SECTIONS = ["Prompt", "App navigation", "Sessions", "Projects", "Text editing", "Selection"] as const
type HelpShortcutSection = (typeof HELP_SHORTCUT_SECTIONS)[number]
export type HelpShortcut = readonly [keys: string, description: string, section: HelpShortcutSection]

type ActionHelp = { [Action in TextEntryAction]: readonly [HelpShortcutSection, string] }

const ACTION_HELP = {
  "move-left": ["Text editing", "Move one character left"],
  "move-right": ["Text editing", "Move one character right"],
  "move-up": ["Text editing", "Move one visual line up"],
  "move-down": ["Text editing", "Move one visual line down"],
  "select-left": ["Selection", "Select one character left"],
  "select-right": ["Selection", "Select one character right"],
  "select-up": ["Selection", "Select one visual line up"],
  "select-down": ["Selection", "Select one visual line down"],
  "line-home": ["Text editing", "Jump to line start"],
  "line-end": ["Text editing", "Jump to line end"],
  "select-line-home": ["Selection", "Select to line start"],
  "select-line-end": ["Selection", "Select to line end"],
  "visual-line-home": ["Text editing", "Jump to wrapped-line start"],
  "visual-line-end": ["Text editing", "Jump to wrapped-line end"],
  "select-visual-line-home": ["Selection", "Select to wrapped-line start"],
  "select-visual-line-end": ["Selection", "Select to wrapped-line end"],
  "buffer-home": ["Text editing", "Jump to entry start"],
  "buffer-end": ["Text editing", "Jump to entry end"],
  "select-buffer-home": ["Selection", "Select to entry start"],
  "select-buffer-end": ["Selection", "Select to entry end"],
  "delete-line": ["Text editing", "Delete current line"],
  "delete-to-line-end": ["Text editing", "Delete to line end"],
  "delete-to-line-start": ["Text editing", "Delete to line start"],
  backspace: ["Text editing", "Delete previous character"],
  delete: ["Text editing", "Delete next character"],
  newline: ["Prompt", "Insert new line"],
  undo: ["Text editing", "Undo text edit"],
  redo: ["Text editing", "Redo text edit"],
  "word-forward": ["Text editing", "Move one word forward"],
  "word-backward": ["Text editing", "Move one word backward"],
  "select-word-forward": ["Selection", "Select one word forward"],
  "select-word-backward": ["Selection", "Select one word backward"],
  "delete-word-forward": ["Text editing", "Delete next word"],
  "delete-word-backward": ["Text editing", "Delete previous word"],
  "select-all": ["Selection", "Select all"],
  submit: ["Prompt", "Send prompt"],
  cancel: ["Prompt", "Close, cancel, or interrupt"],
} satisfies ActionHelp

function displayKey(name: string): string {
  if (["return", "enter", "kpenter"].includes(name)) return "enter"
  if (name === "escape") return "esc"
  if (["left", "right", "up", "down"].includes(name)) return `${name} arrow`
  return name
}

interface DisplayBinding {
  name: string
  ctrl?: boolean
  meta?: boolean
  shift?: boolean
  super?: boolean
}

function displayBinding(binding: DisplayBinding): string {
  // A person has no linefeed key: the byte is what a terminal sends for Ctrl+J.
  if (binding.name === "linefeed") return "ctrl+j"
  return [
    binding.ctrl ? "ctrl" : undefined,
    binding.meta ? "alt" : undefined,
    binding.shift ? "shift" : undefined,
    binding.super ? "super" : undefined,
    displayKey(binding.name),
  ].filter((part) => part !== undefined).join("+")
}

/** The app chord that takes the key. The keymap ignores super, so an app
 *  binding of shift+up also takes shift+super+up. A linefeed counts as the
 *  ctrl+j that the sheet shows for it, so the sheet gives that key one meaning. */
function appChord({ ctrl, meta, shift, name }: DisplayBinding): string {
  if (name === "linefeed") return "ctrl+j"
  return [ctrl && "ctrl", meta && "meta", shift && "shift", name].filter(Boolean).join("+")
}

/** The text entry rows. An app binding takes its chord, such as Home, before
 *  the prompt sees it, so these rows leave that chord out. */
function actionShortcuts(chordFor: Keymap["chordFor"]): HelpShortcut[] {
  const appChords = new Set<string>(DEFAULT_BINDINGS.map(({ commandId }) => chordFor(commandId)))
  const grouped = new Map<string, { section: HelpShortcutSection; description: string; keys: Set<string> }>()
  for (const binding of TEXT_ENTRY_KEY_BINDINGS) {
    const [section, description] = ACTION_HELP[binding.action]
    const id = binding.action
    const group = grouped.get(id) ?? { section, description, keys: new Set<string>() }
    if (!appChords.has(appChord(binding))) group.keys.add(displayBinding(binding))
    grouped.set(id, group)
  }
  return [...grouped.values()].flatMap(({ section, description, keys }) => keys.size > 0 ? [[[...keys].join(" / "), description, section] as const] : [])
}

/** Keys that are neither text-entry actions nor remappable bindings. */
const FIXED_SHORTCUTS: readonly HelpShortcut[] = [
  ["! command", "Run in the project directory · esc returns to the message prompt", "Prompt"],
  ["up arrow", "Open prompt history from the first column", "Prompt"],
  ["up/down arrows · enter · esc", "Navigate prompt lists", "Prompt"],
  ["tab", "Complete slash command", "Prompt"],
  ["right arrow", "Accept the suggestion", "Prompt"],
  ["ctrl+v / super+v", "Paste clipboard image", "Prompt"],
  ["/help", KERNEL_COMMAND_NAMES.help, "Prompt"],
  ["ctrl+shift+a / super+a, then backspace", "Clear entry after Select all", "Selection"],
]

/** One row per run of adjacent bindings that share a label. A pair reads
 *  "a / b"; a longer unmodified run, such as the numbered tabs, reads "first .. last". */
function bindingShortcuts(chordFor: Keymap["chordFor"]): HelpShortcut[] {
  const runs: { readonly label: string; readonly chords: string[]; remapped: boolean }[] = []
  for (const { commandId, label, chord } of DEFAULT_BINDINGS) {
    const key = chordFor(commandId)
    if (!key) continue
    const run = runs.at(-1)
    if (run?.label === label) {
      run.chords.push(key)
      run.remapped ||= key !== chord
    } else runs.push({ label, chords: [key], remapped: key !== chord })
  }
  return runs.map(({ label, chords, remapped }) => [!remapped && chords.length > 2 ? `${chords[0]} .. ${chords.at(-1)}` : chords.join(" / "), label, "App navigation"])
}

/** One row per key of a list view. Labels that share a key, such as mark read
 *  and mark unread, join in one row. */
function viewShortcuts(section: HelpShortcutSection, keys: readonly SessionListKey[]): HelpShortcut[] {
  const labels = new Map<string, string[]>()
  for (const { key, label } of keys) {
    labels.set(key, [...labels.get(key) ?? [], label])
  }
  return [...labels].map(([key, names]) => {
    const description = new Intl.ListFormat("en", { type: "disjunction" }).format(names)
    return [key, `${description.charAt(0).toUpperCase()}${description.slice(1)}`, section]
  })
}

/** Returns the effective keyboard reference, including user-remapped app commands. */
export function helpShortcuts(chordFor: Keymap["chordFor"]): readonly HelpShortcut[] {
  return [
    ...actionShortcuts(chordFor),
    ...FIXED_SHORTCUTS,
    ...bindingShortcuts(chordFor),
    ...viewShortcuts("Sessions", [
      ...Object.values(SESSION_ROW_KEYS),
      { key: chordFor("new"), label: "start a session in the selected project" },
      ...Object.values(SESSION_LIST_KEYS),
    ]),
    ...viewShortcuts("Projects", Object.values(PROJECTS_VIEW_KEYS)),
  ]
}
