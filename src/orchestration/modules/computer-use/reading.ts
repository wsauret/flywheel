import { structuredPatch } from "diff"

/** One control of a window, as the program reports it. Every text is already masked. */
export interface ControlNode {
  readonly role: string
  readonly ref_id?: string | null
  readonly name?: string
  readonly value?: string | null
  readonly states?: readonly string[]
  readonly description?: string
  readonly placeholder?: string
  readonly hint?: string
  readonly role_description?: string
  readonly subrole?: string
  readonly native_id?: { readonly kind: string; readonly value: string }
  readonly children_count?: number
  readonly subtree_truncated?: boolean
  readonly row_count?: number
  readonly column_count?: number
  readonly children?: readonly ControlNode[]
}

/** One control as text. `key` leaves out the ref, because a new reading gives new refs to unchanged controls. */
export interface ReadingLine {
  readonly text: string
  readonly key: string
}

const EXTRA_TEXTS = ["description", "placeholder", "hint", "role_description", "subrole"] as const
/** Edit distance at which the comparison of two readings gives up. Two different windows of 4000 lines then cost about 30 ms. */
const EDIT_SEARCH_LIMIT = 500

export function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`
}

/** The parts of one control in their printed order, with the texts and states that say nothing new left out. */
function controlParts(control: ControlNode) {
  const { role, ref_id: ref, name = "", value, native_id: id, children_count: inside } = control
  const said = new Set(["", name, role])
  const extras = EXTRA_TEXTS.flatMap((field) => {
    const text = control[field] ?? ""
    if (said.has(text)) return []
    said.add(text)
    return [`${field} ${JSON.stringify(text)}`]
  })
  // The program reports `collapsed` for nearly every web node.
  const states = (control.states ?? []).filter((state) => state !== "collapsed" && (state !== "offscreen" || ref))
  if (control.row_count !== undefined) states.push(counted(control.row_count, "row"))
  if (control.column_count !== undefined) states.push(counted(control.column_count, "column"))
  return {
    identity: [...id?.kind === "grid_cell" ? [id.value] : [], ...name ? [JSON.stringify(name)] : []],
    ref: ref ? [ref] : [],
    value: value === undefined || value === null || value === name ? [] : [`= ${JSON.stringify(value)}`],
    details: [
      ...extras,
      ...states.length > 0 ? [`(${states.join(", ")})`] : [],
      ...inside || control.subtree_truncated ? [`[${inside || "more"} inside, not read]`] : [],
    ],
  }
}

/** The line of one control, without indentation. */
export function controlLine(control: ControlNode): string {
  const { identity, ref, value, details } = controlParts(control)
  return [control.role, ...identity, ...ref, ...value, ...details].join(" ")
}

/** The controls below and including `tree`, one line each. A container that says nothing gives its place to its children. */
export function readingLines(tree: ControlNode): ReadingLine[] {
  const lines: ReadingLine[] = []
  function visit(control: ControlNode, depth: number, parentName: string | undefined): void {
    const { role, name, children = [] } = control
    const { identity, ref, value, details } = controlParts(control)
    const silent = ref.length === 0 && details.length === 0 && (
      identity.length === 0 && (role === "unknown" || role === "group" && value.length === 0)
      || role === "statictext" && name !== undefined && name === parentName && value.length === 0
    )
    if (!silent) {
      const indent = "  ".repeat(depth)
      lines.push({
        text: indent + [role, ...identity, ...ref, ...value, ...details].join(" "),
        key: indent + [role, ...identity, ...value, ...details].join(" "),
      })
    }
    for (const child of children) visit(child, silent ? depth : depth + 1, silent ? parentName : name)
  }
  visit(tree, 0, undefined)
  return lines
}

export function sameLines(left: readonly ReadingLine[], right: readonly ReadingLine[]): boolean {
  return left.length === right.length && left.every(({ key }, index) => key === right[index]?.key)
}

/** The changed lines with one line of context, where kept and new lines show the refs of `after`. Undefined when the
 *  whole text serves better: the difference is as long, or the readings have too little in common to compare. */
export function difference(before: readonly ReadingLine[], after: readonly ReadingLine[]): string | undefined {
  const joined = (lines: readonly ReadingLine[]) => lines.map(({ key }) => `${key}\n`).join("")
  const patch = structuredPatch("", "", joined(before), joined(after), "", "", { context: 1, maxEditLength: EDIT_SEARCH_LIMIT })
  if (!patch) return undefined
  const text = patch.hunks.map(({ newStart, lines }) => {
    let next = newStart - 1
    return lines.map((line) => line.startsWith("-") ? `- ${line.slice(1)}` : `${line.charAt(0)} ${after[next++]?.text}`).join("\n")
  }).join("\n...\n")
  return text.length < after.map((line) => line.text).join("\n").length ? text : undefined
}
