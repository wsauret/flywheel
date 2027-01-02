import { expect, it } from "bun:test"
import { readCatchUp } from "../../../../../src/orchestration/modules/catch-up/answer.js"
import { readAbsence } from "../../../../../src/orchestration/modules/catch-up/evidence.js"
import { asAsyncEventReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { catchUpProjects } from "./_catch-up-fixture.js"

const project = catchUpProjects()
const sources = new Map([["m1", { kind: "message", entryId: "entry" } as const]])
const line = { text: "  A\nline. ", sources: ["m1"] }

it("keeps each group within its limit and each headline within two lines of a phone", () => {
  const lines = Array.from({ length: 9 }, () => line)
  const content = readCatchUp(`\`\`\`json\n${JSON.stringify({ headline: `Stands ${"very ".repeat(40)}well.`, needsYou: [line], done: lines, problems: [{ text: "", sources: ["m1"] }, "bad", ...lines] })}\n\`\`\``, sources)
  expect(content?.done).toHaveLength(4)
  expect(content?.open).toHaveLength(3)
  expect(content?.needsYou).toEqual([{ text: "A line.", source: { kind: "message", entryId: "entry" } }])
  expect(content?.headline.length).toBeLessThanOrEqual(85)
  expect(content?.headline).toEndWith("very…")
})

it("keeps the newest messages of a long absence within the bound", async () => {
  const p = project()
  p.person("Go on.")
  for (let index = 0; index < 238; index += 1) p.final(`${index} ${"x".repeat(500)}`)
  const absence = await readAbsence(asAsyncEventReadSurface(p.store), "chat", p.store.currentPosition())
  expect(absence?.messages).toBe(238)
  expect(absence?.kept.at(-1)?.text).toStartWith("237 ")
  const size = absence?.kept.reduce((sum, { text }) => sum + text.length, 0) ?? 0
  expect(size).toBeGreaterThan(59_000)
  expect(size).toBeLessThanOrEqual(60_000)
})
