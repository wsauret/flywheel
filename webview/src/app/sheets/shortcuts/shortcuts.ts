import { appleKeyboard } from "../../controls/mod-key.js"

/** Every keyboard chord the client answers, in one table: the listener that
 *  acts on a chord and the sheet that lists it read the same rows, so a key
 *  cannot work without being shown or be shown without working. `Mod` is the
 *  platform's command key: Cmd on Apple keyboards, Ctrl elsewhere. */

export interface Shortcut {
  /** The keys as a person reads them, `Mod` standing for the command key. */
  readonly keys: readonly string[]
  readonly label: string
  /** A chord the shell answers from anywhere, by `key` value. Rows without
   *  one are the keys of one surface, listed so the sheet is complete. */
  readonly chord?: string
  /** Only offered on a pane wide enough to have a session rail. */
  readonly wide?: true
  /** A key that the workflow agent view answers while no text field has
   *  focus: it opens the previous (-1) or next (1) agent of the workflow
   *  that started. */
  readonly agentMove?: 1 | -1
}

export const SHORTCUT_GROUPS: readonly { title: string; rows: readonly Shortcut[] }[] = [
  { title: "Prompt", rows: [
    { keys: ["Enter"], label: "Send the message" },
    { keys: ["!", "Space"], label: "Start a shell command in the project" },
    { keys: ["Enter"], label: "Run the shell command" },
    { keys: ["Esc"], label: "Return to the session and keep the command text" },
    { keys: ["Shift", "Enter"], label: "Start a new line" },
    { keys: ["Esc"], label: "Skip the question at the prompt" },
    { keys: ["Esc"], label: "Interrupt the running turn while no question waits" },
    { keys: ["↑", "↓"], label: "Recall an earlier message" },
    { keys: ["/"], label: "Open the command menu" },
    { keys: ["↑", "↓"], label: "Select a command" },
    { keys: ["←", "→"], label: "Change the selected setting" },
    { keys: ["Tab"], label: "Complete a command for editing" },
    { keys: ["Enter"], label: "Run the selected command" },
    { keys: ["Esc"], label: "Close the command menu" },
    { keys: ["↑", "↓"], label: "Select a file after @" },
    { keys: ["Enter", "Tab"], label: "Add the selected file to the message" },
    { keys: ["Esc"], label: "Close the file list and keep the text after @" },
  ] },
  { title: "App navigation", rows: [
    { keys: ["Mod", "F"], label: "Find in transcripts", chord: "f" },
    { keys: ["Mod", "K"], label: "Switch session", chord: "k" },
    { keys: ["Mod", "B"], label: "Show or hide the session list", chord: "b", wide: true },
    { keys: ["Mod", "/"], label: "Show keyboard shortcuts", chord: "/" },
  ] },
  { title: "Session search", rows: [
    { keys: ["Enter"], label: "Open the first session that the search finds" },
    { keys: ["↓", "↑"], label: "Move between the search and the sessions" },
  ] },
  { title: "Find", rows: [
    { keys: ["Enter"], label: "Open the selected result, or go to the next match" },
    { keys: ["Shift", "Enter"], label: "Go to the previous match" },
    { keys: ["↓", "↑"], label: "Go to the next or previous result" },
    { keys: ["Alt", "C"], label: "Match case" },
    { keys: ["Alt", "R"], label: "Search with a regular expression" },
    { keys: ["Esc"], label: "Close find" },
  ] },
  { title: "Workflows", rows: [
    { keys: ["↑", "↓", "Home", "End"], label: "Select a line of a workflow's card" },
    { keys: ["Enter"], label: "Open the selected agent, or expand or fold its phase" },
    { keys: ["→", "←"], label: "Expand or fold the selected phase" },
    { keys: ["Esc"], label: "Interrupt the open agent of a workflow" },
    { keys: ["["], label: "Open the previous agent of a workflow", agentMove: -1 },
    { keys: ["]"], label: "Open the next agent of a workflow", agentMove: 1 },
  ] },
  { title: "Images", rows: [
    { keys: ["+", "-"], label: "Zoom an open image in or out" },
    { keys: ["0"], label: "Fit an open image to the window" },
  ] },
]

export const SHORTCUTS: readonly Shortcut[] = SHORTCUT_GROUPS.flatMap(group => group.rows)

interface ChordEvent {
  readonly key: string
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly altKey: boolean
  readonly shiftKey: boolean
}

/** The shortcut this key event is, if it is one: the command key and one
 *  key, nothing else held, so an editor's own chords, typed text and the
 *  Control keys that edit text on a Mac stay untouched. */
export function chordFor(event: ChordEvent, platform: string): Shortcut | undefined {
  const [mod, other] = appleKeyboard(platform) ? [event.metaKey, event.ctrlKey] : [event.ctrlKey, event.metaKey]
  if (!mod || other || event.altKey || event.shiftKey) return undefined
  const key = event.key.toLowerCase()
  return SHORTCUTS.find((shortcut) => shortcut.chord === key)
}

/** The row a workflow agent view moves to for this key event, if it is one
 *  of its keys with no command key held. A layout that types a bracket with
 *  Option or AltGr still reaches it. The caller checks that no text field
 *  has focus. */
export function agentMoveFor(event: ChordEvent): 1 | -1 | undefined {
  if (event.metaKey || event.ctrlKey) return undefined
  return SHORTCUTS.find((shortcut) => shortcut.agentMove !== undefined && shortcut.keys[0] === event.key)?.agentMove
}
