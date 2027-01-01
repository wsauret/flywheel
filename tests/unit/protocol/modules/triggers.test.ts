import { expect, test } from "bun:test"
import { triggersDomain, type TriggerRow } from "../../../../src/protocol/modules/triggers.js"

test("Watching keeps snapshot order when a watch changes, starts or stops", () => {
  const first: TriggerRow = {
    id: "first", ownerId: "chat", targetId: "chat", title: "Review", status: "Scheduled",
    rule: "Once", instructions: "Review", paused: false, lastEvent: null, nextAt: 1000,
  }
  const second = { ...first, id: "second" }
  const third = { ...first, id: "third" }
  const paused = { ...second, paused: true, status: "Paused", nextAt: null }
  const { patch } = triggersDomain.view
  const updated = patch({ kind: "triggers.changed", id: second.id, row: paused }, [first, second])
  expect(updated).toEqual([first, paused])
  const added = patch({ kind: "triggers.changed", id: third.id, row: third }, updated ?? undefined)
  expect(added).toEqual([first, paused, third])
  expect(patch({ kind: "triggers.changed", id: second.id, row: null }, added ?? undefined)).toEqual([first, third])
})
