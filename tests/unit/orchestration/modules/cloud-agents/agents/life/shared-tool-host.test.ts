import { expect, test } from "bun:test"
import { createSharedToolHost } from "../../../../../../../src/orchestration/modules/cloud-agents/agents/life/shared-tool-host.js"

const IMAGE = { arn: "image", version: "1.0", builtAt: 0, inputs: { setupScript: "", dependencyFiles: "", recipe: "1", commit: "image", head: "head" } }

function store() {
  const files = { made: 0, deleted: 0, fails: false }
  const clock = { now: 0 }
  const shared = createSharedToolHost({
    now: () => clock.now, bundle: async () => ({ digest: "0123456789abcdef", sha256: "0".repeat(64), bytes: 1, runtime: "1", path: "/bundle" }),
    share: async () => {
      if (files.fails) throw new Error("no store")
      files.made += 1
      return { address: `address-${files.made}`, sha256: "0".repeat(64), [Symbol.asyncDispose]: async () => { files.deleted += 1 } }
    },
  })
  return { files, clock, shared }
}

test("machines that start together share one upload, which goes with the last of them", async () => {
  const { files, shared } = store()
  const users = await Promise.all(Array.from({ length: 20 }, () => shared(IMAGE)))
  expect(new Set(users.map(({ address }) => address))).toEqual(new Set(["address-1"]))
  for (const user of users.slice(1)) await user[Symbol.asyncDispose]()
  expect(files).toMatchObject({ made: 1, deleted: 0 })
  await users[0]?.[Symbol.asyncDispose]()
  expect(files).toMatchObject({ made: 1, deleted: 1 })
})

test("a machine that comes when the address can end gets another upload, and each one is deleted", async () => {
  const { files, clock, shared } = store()
  const first = await shared(IMAGE)
  clock.now = 11 * 60_000
  const second = await shared(IMAGE)
  expect(second.address).toBe("address-2")
  await first[Symbol.asyncDispose]()
  expect(files.deleted).toBe(1)
  expect((await shared(IMAGE)).address).toBe("address-2")
})

test("a failed upload is tried again by the next machine", async () => {
  const { files, shared } = store()
  files.fails = true
  await expect(shared(IMAGE)).rejects.toThrow("no store")
  files.fails = false
  expect((await shared(IMAGE)).address).toBe("address-1")
})
