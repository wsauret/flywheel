import { expect, it } from "bun:test"

// Each import has its own seed, so no other file of this process gets one.
const fresh = async (name: string): Promise<typeof import("../../../../../src/infra/substrate/facts/unique-id.js")> => await import(`../../../../../src/infra/substrate/facts/unique-id.js?${name}`)

it("makes every identity of a cloud machine from what the project's computer gave it, and never from the machine's own random source", async () => {
  const made = async (name: string, entropy: string): Promise<readonly string[]> => {
    const { seedUniqueIds, uniqueId } = await fresh(name)
    seedUniqueIds(entropy)
    return [uniqueId(), uniqueId()]
  }
  const first = await made("first", "entropy of one machine")
  expect(await made("again", "entropy of one machine")).toEqual(first)
  const ids = [...first, ...await made("second", "entropy of another machine")]
  expect(new Set(ids).size).toBe(4)
  for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/)
})
