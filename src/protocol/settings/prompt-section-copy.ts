import { neededPromptSection, PROMPT_SECTION_SWITCHES, promptSectionsOff, type PromptSectionPassage, type PromptSectionPreview, type PromptSectionSwitch } from "./prompt-sections.js"
import { settingCatalogRow } from "./setting-catalog.js"

/** How every client words the view of the built-in instructions: nine switches, and beside them the exact text of
 *  the highlighted one (PI-CAP-036). */

/** When a change takes effect (PI-CAP-037). */
export const PROMPT_SECTIONS_APPLY = "A change applies from each session's next message."

/** The one control that writes several switches. Nothing turns every section off. */
export const PROMPT_SECTIONS_ALL_ON = "Turn every section on"

/** The preview while no chat is in front: the text follows the model and the tools of a chat. */
export const PROMPT_SECTIONS_NO_CHAT = "Open a session to read the text that it sends."

const { topic, label } = settingCatalogRow("disabled-prompt-sections")

/** Each switch as a result of its own in a settings search, which opens the view on that switch. */
export const PROMPT_SECTION_RESULTS = PROMPT_SECTION_SWITCHES.map(({ id, name, description }) => ({
  kind: "prompt-section" as const, id: `prompt-section:${id}`, section: id, label: name, description, topic: `${topic} › ${label}`,
}))

/** The value beside the settings row that opens the view. */
export function promptSectionsSummary(disabled: readonly string[]): string {
  const off = promptSectionsOff(disabled).length
  return off === 0 ? "All on" : `${off} off`
}

export interface PromptSectionState {
  /** Whether the section is sent. */
  readonly on: boolean
  /** Why the section is off whatever its own switch says. The switch takes no change while this is set. */
  readonly held: string | undefined
}

/** What the switch of `id` shows while the account's list names `disabled`. */
export function promptSectionState(id: PromptSectionSwitch, disabled: readonly string[]): PromptSectionState {
  const off = promptSectionsOff(disabled)
  const needed = PROMPT_SECTION_SWITCHES.find((section) => section.id === neededPromptSection(id))
  return { on: !off.includes(id), held: needed && off.includes(needed.id) ? `Off while ${needed.name} is off` : undefined }
}

/** The state and the size of the highlighted section, after its name at the head of the preview. `preview` is
 *  undefined until its text arrived. */
export function promptSectionHead({ on, held }: PromptSectionState, preview: PromptSectionPreview | undefined): string {
  const state = on ? "On" : `${held ?? "Off"}, not sent`
  if (preview === undefined || preview.texts.length === 0) return state
  const size = preview.texts.flatMap(({ passages }) => passages).reduce((sum, passage) => sum + passage.on.length, 0)
  return `${state} · ${size.toLocaleString("en-US")} characters`
}

/** The heading over text that the chat itself does not get, or undefined over the chat's own text. */
export function promptSectionReaderHeading(reader: PromptSectionPreview["texts"][number]["reader"]): string | undefined {
  if (reader.kind === "chat") return undefined
  return `Only the agents ${reader.models === undefined ? "that this session starts" : `on ${reader.models.join(" and ")}`} get this:`
}

/** The heading over what `passage` sends while its switch is off. */
export function promptSectionOffHeading({ on }: PromptSectionPassage): string {
  return on === "" ? "While this is off, it adds:" : "While this is off, it says instead:"
}
