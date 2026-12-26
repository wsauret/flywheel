import { expect, test } from "bun:test"
import { createConflictTurns } from "../../../../../../src/orchestration/modules/cloud-agents/landing/conflict-turns.js"

const directory = "/scratch/project"

test("only an agent whose conflict shares a file waits, until the one before it let go", async () => {
  const turns = createConflictTurns()
  expect(await turns.take(directory, "a", ["index.ts"])).toBe(true)
  expect(await turns.take(directory, "b", ["other.ts"])).toBe(true)
  expect(await turns.take("/scratch/copy", "c", ["index.ts"])).toBe(true)
  // Its own turn never waits, also when the conflict grew by a file of another agent.
  expect(await turns.take(directory, "a", ["index.ts", "other.ts"])).toBe(true)

  let went = false
  const waits: boolean[] = []
  const waiting = turns.take(directory, "d", ["index.ts"], { onWait: (wait) => { waits.push(wait) } }).then((now) => { went = true; return now })
  turns.release(directory, "b")
  await Bun.sleep(0)
  expect([went, waits]).toEqual([false, [true]])
  turns.release(directory, "a")
  expect(await waiting).toBe(false)
  expect(waits).toEqual([true, false])
  expect(await turns.take(directory, "d", ["index.ts"])).toBe(true)
})

test("an agent that takes too long, or that gives up its wait, holds nobody back", async () => {
  const turns = createConflictTurns({ longestTurnMs: 5 })
  expect(await turns.take(directory, "slow", ["index.ts"])).toBe(true)
  const stop = new AbortController()
  const stopped = turns.take(directory, "stopped", ["index.ts"], { signal: stop.signal })
  stop.abort(new Error("interrupted"))
  await expect(stopped).rejects.toThrow("interrupted")
  expect(await turns.take(directory, "next", ["index.ts"])).toBe(false)
})

test("an agent whose time is over waits like any other when it conflicts again", async () => {
  const turns = createConflictTurns({ longestTurnMs: 5 })
  expect(await turns.take(directory, "slow", ["index.ts"])).toBe(true)
  expect(await turns.take(directory, "next", ["index.ts"])).toBe(false)
  expect(await turns.take(directory, "slow", ["index.ts"])).toBe(false)
})

test("an interrupted agent takes no turn", async () => {
  const turns = createConflictTurns()
  await expect(turns.take(directory, "a", ["index.ts"], { signal: AbortSignal.abort(new Error("interrupted")) })).rejects.toThrow("interrupted")
  expect(await turns.take(directory, "b", ["index.ts"])).toBe(true)
})
