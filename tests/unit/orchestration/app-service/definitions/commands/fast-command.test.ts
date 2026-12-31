import { expect, test } from "bun:test"
import { createFastSwitch, fastCommand } from "../../../../../../src/orchestration/app-service/definitions/commands/fast-command.js"
import { roleSlot } from "../../../../../../src/orchestration/config/models/role-selection.js"
import type { ModelAssignmentRow, ModelOptionRow } from "../../../../../../src/protocol/auth/model-assignment-protocol-types.js"
import { inMemoryEventReader } from "../../../../../helpers/in-memory-event-reader.js"
import { asAsyncEventReadSurface } from "../../../../../../src/infra/substrate/store/event-store-types.js"

const MODEL = "gpt-6.3-astra"

/** Runs `/fast` on a session whose requests the seat `roleId` serves. */
function fast(input: { readonly roleId?: string; readonly runsFast?: boolean; readonly option?: Partial<ModelOptionRow>; readonly seat?: "none" }) {
  let on = false
  const toggled: string[] = []
  const slot = roleSlot(input.roleId ?? "chat")
  const switchFast = createFastSwitch({
    roles: { snapshot: async () => ({ assignments: {}, serving: { slot } }) },
    assignments: {
      toggleSpeed: async (sessionId, seat) => { toggled.push(`${sessionId}:${seat.roleId}`); on = !on; return on ? "fast" : "standard" },
      loadAssignments: async ({ slots }) => input.seat === "none" ? [] : slots.map((seat): ModelAssignmentRow => ({
        slot: seat, label: "Seat", model: MODEL, effort: "medium", modelSource: "explicit", matchesInheritedPair: false, configured: { kind: "absent" },
        ...(on ? { speed: "fast" } : {}), ...(on && input.runsFast !== false ? { runsFast: true } : {}),
      })),
      listModelOptions: async ({ slot: seat }) => [{ slot: seat, model: MODEL, label: MODEL, selectable: true, efforts: ["medium"], effort: "medium", providers: [], ...input.option }],
    },
  })
  const run = async (sessionId: string, argument?: string) => fastCommand.execute({
    session: { id: sessionId, facts: () => { throw new Error("/fast records no fact of its own") }, switchFast: () => switchFast(sessionId) },
    projectionReader: asAsyncEventReadSurface(inMemoryEventReader([])),
  }, argument)
  return { run, toggled }
}

test("/fast switches the seat that serves the transcript in view, a child's own included, and answers in the provider's words", async () => {
  const { run, toggled } = fast({ roleId: "explorer", option: { fast: { description: "2x speed, increased usage", cost: { input: 4, output: 16 } }, cost: { input: 2, output: 8 } } })
  expect(await run("child")).toEqual({ kind: "message", message: "Fast is on: 2x speed, increased usage. Only providers that offer Fast can reply." })
  expect(await run("child")).toEqual({ kind: "message", message: "Fast is off." })
  expect(toggled).toEqual(["child:explorer", "child:explorer"])
})

test.each([
  { name: "the fast price against the standard price when the provider gives no words", input: { option: { fast: { cost: { input: 10, output: 50 } }, cost: { input: 5, output: 25 } } }, message: "Fast is on: faster replies at $10 in and $50 out per million tokens, instead of $5 and $25. Only providers that offer Fast can reply." },
  { name: "that the choice is saved when the model answers at standard speed", input: { runsFast: false }, message: `Fast is saved, but no eligible provider offers it for ${MODEL}. Replies use standard speed.` },
  { name: "that the choice is saved when no model can serve", input: { seat: "none" as const }, message: "Fast is saved, but no model can serve now." },
])("/fast says $name", async ({ input, message }) => {
  expect(await fast(input).run("chat")).toEqual({ kind: "message", message })
})

test("/fast with a word changes nothing", async () => {
  const { run, toggled } = fast({})
  expect(await run("chat", "off")).toMatchObject({ kind: "warning" })
  expect(toggled).toEqual([])
})
