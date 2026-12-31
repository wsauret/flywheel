import { canonicalModelId } from "../../../../infra/providers/model-id.js"
import type { ModelOptionRow } from "../../../../protocol/auth/model-assignment-protocol-types.js"
import { fastOfferText } from "../../../../protocol/client/format.js"
import { KERNEL_COMMAND_NAMES } from "../../../../protocol/commands/command-names.js"
import type { TranscriptCommand } from "../../../module-contract/module-catalog.js"
import type { ServingModelAssignmentService } from "../../auth/models/model-assignment-admission.js"
import type { RoleProtocolProjection } from "../../auth/models/role-protocol-projection.js"

/** What a switch of Fast left on the seat that serves one session. */
export type FastSwitch =
  | { readonly kind: "off" }
  /** `offer` is absent when no eligible route offers Fast, and `model` when no
   *  model can serve the seat. */
  | { readonly kind: "on"; readonly model?: string; readonly offer?: Parameters<typeof fastOfferText>[0] }

/** Switches Fast on the seat that serves a session's next request, a child's own seat included (PI-MODEL-106). */
export function createFastSwitch(deps: {
  readonly roles: Pick<RoleProtocolProjection, "snapshot">
  readonly assignments: Pick<ServingModelAssignmentService, "toggleSpeed" | "loadAssignments" | "listModelOptions">
}): (sessionId: string) => Promise<FastSwitch> {
  return async (sessionId) => {
    const slot = (await deps.roles.snapshot(sessionId))?.serving?.slot
    if (slot === undefined) throw new Error("This session or agent has no model seat to switch.")
    if (await deps.assignments.toggleSpeed(sessionId, slot) === "standard") return { kind: "off" }
    const scope = { kind: "session", sessionId } as const
    const [seat] = await deps.assignments.loadAssignments({ scope, slots: [slot] })
    if (seat === undefined) return { kind: "on" }
    if (!seat.runsFast) return { kind: "on", model: seat.model }
    const option: ModelOptionRow | undefined = (await deps.assignments.listModelOptions({ scope, slot })).find(({ model }) => model === canonicalModelId(seat.model))
    return { kind: "on", model: seat.model, offer: { fast: option?.fast ?? {}, ...(option?.cost === undefined ? {} : { cost: option.cost }) } }
  }
}

function fastSwitchText(result: FastSwitch): string {
  if (result.kind === "off") return "Fast is off."
  if (result.offer !== undefined) return `Fast is on: ${fastOfferText(result.offer)}. Only providers that offer Fast can reply.`
  return result.model === undefined ? "Fast is saved, but no model can serve now." : `Fast is saved, but no eligible provider offers it for ${result.model}. Replies use standard speed.`
}

export const fastCommand = {
  id: "fast",
  title: KERNEL_COMMAND_NAMES.fast,
  description: "Turn faster replies on or off for this session or agent",
  aliases: [],
  menu: { group: "top", rank: 25 },
  target: { kind: "transcript-in-view" },
  async execute(host, argument) {
    // A switch that ignored "/fast off" could turn a paid option on.
    if (argument?.trim()) return { kind: "warning", message: "/fast takes no words. It switches Fast on or off." }
    return { kind: "message", message: fastSwitchText(await host.session.switchFast()) }
  },
} satisfies TranscriptCommand
