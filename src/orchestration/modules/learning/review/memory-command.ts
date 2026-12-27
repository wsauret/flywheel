/** The `/memory` chat command: `/memory maintain` runs one memory curation and
 *  delivers its proposal as the chat's next turn, where the chat asks the
 *  person which operations to apply (PI-AGENT-153); `/memory history` shows
 *  the project's memory writes and proposals (PI-AGENT-155). */

import type { CommandOutcome } from "../../../../protocol/commands/command-catalog-protocol-types.js"
import type { CommandHost } from "../../../app-service/definitions/commands/command-host.js"
import { learningChatHost } from "./chat-review.js"
import { memoryCurationApplyInstructions, memoryCurationAsks, memoryCurationChoices, renderMemoryCurationProposal } from "../curation/memory-curation.js"
import { memoryHistoryRows, memoryJournal, renderMemoryHistory } from "../curation/memory-journal.js"

const USAGE = "Use /memory maintain to tidy saved memories, or /memory history to see what was saved."

export async function runMemoryCommand(host: CommandHost, argument: string | undefined): Promise<CommandOutcome> {
  const verb = argument?.trim()
  if (verb === "history") {
    const text = renderMemoryHistory(memoryHistoryRows(await memoryJournal(host.projectionReader).replay()))
    if (!host.session) return { kind: "message", message: text }
    await host.session.systemLine(text)
    return { kind: "none" }
  }
  if (verb !== "maintain") return { kind: verb ? "warning" : "message", message: USAGE }

  const session = host.session
  const learning = await session?.host(learningChatHost)
  if (!session || !learning) return { kind: "unavailable", message: "Memory curation needs an open session with learning on" }
  const outcome = await learning.curateMemory()
  if (outcome.kind === "unavailable") {
    await session.systemLine(outcome.reason, "error")
    return { kind: "none" }
  }
  const { proposal } = outcome
  const handling = learning.curationHandling()
  // A proposal is applied only through one structured question, so with
  // nothing to choose, or no question to ask it with, it is only shown.
  if (!memoryCurationAsks(proposal, handling)) {
    const unasked = memoryCurationChoices(proposal).length > 0
      ? "\n\nApplying a proposal needs the Ask User capability, which is off in this session. Nothing was changed."
      : ""
    await session.systemLine(`${renderMemoryCurationProposal(proposal)}${unasked}`)
    return { kind: "none" }
  }
  const delivered = await session.prompt({
    text: "Review the memory curation proposal with me and apply only the operations I choose.",
    label: "/memory maintain",
    args: "maintain",
    context: memoryCurationApplyInstructions(proposal, handling),
  })
  return delivered ? { kind: "none" } : { kind: "warning", message: `Unable to deliver the memory curation proposal to ${session.id}` }
}
