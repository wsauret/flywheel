/**
 * The kernel's sections of the built-in instructions (ARCH-CONTEXT-051): the nine that a person can turn off, and
 * the ones that have no switch, each with the reason. A module contributes the sections of its own text through its
 * descriptor, and `composedPromptSections` lists both. Prompt text joins a section by the capability term
 * `section:<id>`, so a section that is off and a tool that is off remove text in the same way.
 *
 * The account's `disabled_prompt_sections` names only what is off, so a section that a newer release adds is on. A
 * release that renames a section converts that list.
 */

/** What a person reads about one section. */
interface PromptSectionCopy {
  readonly name: string
  readonly description: string
}

/** One section of the composed list. `because` says why a section has no switch; a section without it has one. */
export interface PromptSection extends PromptSectionCopy {
  readonly id: string
  readonly because?: string
}

/** The sections that a person can turn off, in the order that Settings lists them. */
const SWITCHES = {
  publishing: { name: "Commit and push", description: "Commit and push each finished change without asking." },
  worktrees: { name: "Worktrees", description: "Make each edit in a separate Git worktree." },
  autonomy: { name: "Finish without asking", description: "Decide open choices and keep working until the task is done." },
  method: { name: "Working method", description: "Prove claims, verify and review each change, and stay in scope." },
  design: { name: "Elegant design", description: "Prefer the most elegant design over the smallest change." },
  writing: { name: "Comments and documents", description: "Rules for code comments, API contracts, and prose." },
  logging: { name: "Logging", description: "Rules for the log records that new code writes." },
  "reply-style": { name: "Reply style", description: "Plain words, short updates, and few code names in replies." },
  "model-tuning": { name: "Model tuning", description: "Extra guidance for the model in use, from its maker's advice." },
} as const satisfies { readonly [id: string]: PromptSectionCopy }

export type PromptSectionSwitch = keyof typeof SWITCHES

/** The kernel's sections that have no switch. */
const FIXED = {
  basics: { name: "Agent basics", description: "Who the agent is and how a session works.", because: "Without it, a notice from Flywheel or a tool result reads like the person's words." },
  permissions: { name: "Permission and care", description: "What needs the person's permission, and what to protect.", because: "No tool enforces these rules, so the text is the only guard." },
  delegation: { name: "Delegation", description: "When to start another agent.", because: "It goes away with the tools that start agents." },
  tools: { name: "Tool rules", description: "How to use the tools of the request.", because: "Calls fail without it. The text of a tool goes away with the tool." },
  scratchpad: { name: "Scratchpad", description: "Where temporary files go.", because: "Agents need the path of the folder." },
  "session-identity": { name: "Agent identity", description: "Which agent this is and how it reaches the others.", because: "Messages between agents need the ids." },
  environment: { name: "Environment", description: "Facts of the machine and the working directory.", because: "Commands and paths depend on these facts." },
  checkpoint: { name: "Checkpoint", description: "How to save working notes before the context resets.", because: "Without it, a long session loses its state at a reset." },
  "inherited-intent": { name: "Design intent", description: "The approved design that an agent inherits from the session that started it.", because: "The agent works toward what the person approved." },
  "own-instructions": { name: "Your own instructions", description: "AGENTS.md files, and the prompt files that a person wrote.", because: "Flywheel always sends the text of a person or a repository whole." },
} as const satisfies { readonly [id: string]: PromptSectionCopy & { readonly because: string } }

/** A section that the kernel states. */
export type KernelPromptSectionId = PromptSectionSwitch | keyof typeof FIXED

export const isPromptSectionSwitch = (id: string): id is PromptSectionSwitch => Object.hasOwn(SWITCHES, id)

// SAFETY: SWITCHES is the closed, local declaration table above.
// oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: Object.keys erases literal keys
const SWITCH_IDS = Object.keys(SWITCHES) as PromptSectionSwitch[]

/** The sections that a person can turn off, with their names, in display order. */
export const PROMPT_SECTION_SWITCHES: readonly (PromptSectionCopy & { readonly id: PromptSectionSwitch })[] = SWITCH_IDS.map((id) => ({ id, ...SWITCHES[id] }))

/** The kernel's part of the composed list. */
export const KERNEL_PROMPT_SECTIONS: readonly PromptSection[] = [
  ...PROMPT_SECTION_SWITCHES,
  ...Object.entries(FIXED).map(([id, section]) => ({ id, ...section })),
]

/** The switch that `id` needs: while it is off, `id` is off too, whatever its own switch says. An edit in a worktree
 *  that nobody publishes would stay hidden there. */
export function neededPromptSection(id: PromptSectionSwitch): PromptSectionSwitch | undefined {
  return id === "worktrees" ? "publishing" : undefined
}

/** The sections that are off while the account's list names `disabled`: each one that it names, and each one that
 *  needs one of these. An id that this build does not know turns nothing off. In the order of the switches, so equal
 *  selections are equal lists. */
export function promptSectionsOff(disabled: readonly string[]): readonly PromptSectionSwitch[] {
  return SWITCH_IDS.filter((id) => {
    const needed = neededPromptSection(id)
    return disabled.includes(id) || (needed !== undefined && disabled.includes(needed))
  })
}

/** Who reads a text of the preview: the chat, or the agents that it starts. `models` names the models whose agents
 *  read it, for a text that agents on another model do not get. */
type PromptSectionReader =
  | { readonly kind: "chat" }
  | { readonly kind: "agents"; readonly models?: readonly string[] }

/** One passage of a prompt that a switch changes: what it sends while the switch is on, and what stands in its place
 *  while the switch is off. Each is empty when that side sends nothing there. */
export interface PromptSectionPassage {
  readonly on: string
  readonly off: string
}

/** What one switch turns on and off for one chat (PI-CAP-036), as the chat's next message would send it, whether the
 *  switch is on or off now. */
export interface PromptSectionPreview {
  readonly id: PromptSectionSwitch
  /** The passages of the chat first, in the order of its prompt, then the passages that only its agents get. */
  readonly texts: readonly { readonly reader: PromptSectionReader; readonly passages: readonly PromptSectionPassage[] }[]
  /** Why nobody gets text of the section. Present exactly while `texts` is empty. */
  readonly reason?: string
}

/** One edit of the account's list. It names what the person did, not the list that results, so an edit that waits
 *  for an earlier one keeps both. */
export type PromptSectionChange =
  | { readonly kind: "turn"; readonly id: PromptSectionSwitch; readonly on: boolean }
  /** Turns every section on. */
  | { readonly kind: "all-on" }

/** The account's list after `change`, or `disabled` itself when the edit changes nothing. Every edit keeps an id
 *  that this build does not know. */
export function changePromptSections(disabled: readonly string[], change: PromptSectionChange): readonly string[] {
  if (change.kind === "all-on") {
    const unknown = disabled.filter((id) => !isPromptSectionSwitch(id))
    return unknown.length === disabled.length ? disabled : unknown
  }
  const { id, on } = change
  if (on === !disabled.includes(id)) return disabled
  return on ? disabled.filter((candidate) => candidate !== id) : [...disabled, id]
}
