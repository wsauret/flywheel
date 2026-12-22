import { expect, test } from "bun:test"
import { fixture } from "../_executor-generations-fixture.js"

test.each([0, 1, undefined])("an ordinary stop retains its witness unless it proved there is no work (%p rows)", async (continuations) => {
  const receipts: boolean[] = []
  const f = fixture({
    stopResult: continuations === undefined ? { settled: true } : { settled: true, successorRows: { continuations, handovers: 0 } },
    recovery: {
      prepare: async () => ({ handoffId: "generation", ownerStamps: [] }),
      finish: async (_witness, _handedOff, owed) => { receipts.push(owed) },
    },
  })
  await f.generations.serving("person")
  await f.generations.close()
  expect(receipts).toEqual([continuations !== 0])
})
