import { INITIALIZING_DESCRIPTION } from "../../infra/substrate/events/output-blocks.js"
import type { FrontendOutputBlock, FrontendToolEntry } from "../runtime/app-service-types.js"

/** A subagent or workflow launch that failed before any child existed. A card
 *  with a child link has a session to open, so it stays a card. A forked
 *  chat's copy states a run that existed, also once its link is gone. */
type RefusedLaunch = Extract<FrontendOutputBlock, { kind: "agentGroup"; status: "error" }>

export function isRefusedLaunch(block: FrontendOutputBlock): block is RefusedLaunch {
  return block.kind === "agentGroup" && block.status === "error" && block.linkUri === undefined && !block.copied
}

const REFUSED_LAUNCH_ROW = "refused_launch"

// The terminal compares the members of a group by reference, so one block
// always gives one entry.
const entries = new WeakMap<RefusedLaunch, FrontendToolEntry>()

/** Client-only view adapter that shows a refused launch as a failed call of
 *  its tool group (PI-INTERACTION-224). The launch remains an agent card in
 *  history and on the wire, and the entry keeps its identity. `errorMessage`
 *  is the card's message, and `content` is the whole reason. */
export function refusedLaunchEntry(launch: RefusedLaunch): FrontendToolEntry {
  const known = entries.get(launch)
  if (known !== undefined) return known
  const { message, detail } = launch.failure
  const entry: FrontendToolEntry = {
    kind: "tool", id: launch.id, name: REFUSED_LAUNCH_ROW, action: "ui_meta", status: "error", timestamp: launch.timestamp,
    presentation: launchPresentation(launch),
    errorMessage: message,
    content: detail === undefined ? message : `${message}\n${detail}`,
  }
  entries.set(launch, entry)
  return entry
}

/** A launch refused before its input named a persona, a goal or a run holds
 *  the tool's own name and a placeholder there, and neither is a subject. */
function launchPresentation({ containerKind, label, description }: RefusedLaunch) {
  const name = containerKind === "workflow" ? "Workflow" : "Subagent"
  const named = label === name ? "" : label
  if (containerKind === "workflow") return { name, detail: named }
  const goal = description === INITIALIZING_DESCRIPTION ? "" : description
  return { name, detail: [named && `[${named}]`, goal].filter(Boolean).join(" ") }
}

export function isRefusedLaunchEntry(tool: { readonly name: string }): boolean {
  return tool.name === REFUSED_LAUNCH_ROW
}
