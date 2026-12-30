import { expect, test } from "bun:test"
import { createDraftCache } from "../../../../../../src/tui/components/composer/create-draft-cache.js"
import { projectFilesFrom } from "../../../../../helpers/project-files.js"
import flywheelThemeJson from "../../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../../src/tui/context/theme/resolve.js"
import { mountPrompt, typeAsHuman } from "../prompt-area-fixture.js"

const theme = resolveTheme(flywheelThemeJson, "dark")

async function openPicker() {
  const reads = new Map<string, PromiseWithResolvers<readonly string[]>>()
  const submitted: string[] = []
  const result = await mountPrompt({
    draftCache: createDraftCache(), foregroundId: () => "chat", width: 60, height: 14,
    onSubmit: ({ text }) => { submitted.push(text); return true },
    projectFiles: projectFilesFrom((query) => { const read = Promise.withResolvers<readonly string[]>(); reads.set(query, read); return read.promise }),
  })
  const lines = async () => { await Bun.sleep(2); await result.renderOnce(); return result.captureCharFrame().split("\n") }
  await result.renderOnce()
  await typeAsHuman(result.mockInput, "@a")
  await lines()
  reads.get("a")!.resolve(["alpha.ts", "apple.ts", "zebra-a.ts"])
  return { ...result, reads, submitted, lines }
}

test("a late answer moves no row, and Enter, Tab and a press neither insert an earlier file nor send the message", async () => {
  const prompt = await openPicker()
  try {
    const before = await prompt.lines()
    expect(before.join("\n")).toContain("zebra-a.ts")
    await typeAsHuman(prompt.mockInput, "m")
    const waiting = await prompt.lines()
    const divider = waiting.findIndex((line) => line.includes("Updating..."))
    expect(divider).toBeGreaterThan(0)
    expect(waiting.toSpliced(divider, 1).map((line) => line.replace("@am ", "@a  "))).toEqual(before.toSpliced(divider, 1))
    prompt.mockInput.pressEnter()
    prompt.mockInput.pressTab()
    await prompt.mockMouse.click(6, waiting.findIndex((line) => line.includes("apple.ts")))
    expect(await prompt.lines()).toEqual(waiting)
    expect(prompt.submitted).toEqual([])
    prompt.reads.get("am")!.resolve(["ample.ts"])
    const answered = await prompt.lines()
    expect(answered.join("\n")).toContain("ample.ts")
    expect(answered.join("\n")).not.toMatch(/apple\.ts|Updating/)
    prompt.mockInput.pressEnter()
    expect((await prompt.lines()).join("\n")).toContain("@ample.ts")
    expect(prompt.submitted).toEqual([])
  } finally { prompt.renderer.destroy() }
})

test("a failed query shows the reason and Retry in place of the earlier files, and its reread shows a wait without Retry", async () => {
  const prompt = await openPicker()
  const colour = (text: string) => prompt.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes(text))?.fg.toInts()
  try {
    await prompt.lines()
    await typeAsHuman(prompt.mockInput, "m")
    await prompt.lines()
    prompt.reads.get("am")!.reject(new Error("disk is gone"))
    const failed = await prompt.lines()
    const row = failed.findIndex((line) => line.includes("Could not list files: disk is gone"))
    const retry = { x: failed[row]!.indexOf("Retry"), y: row }
    expect(retry.x).toBeGreaterThan(0)
    expect(failed.join("\n")).not.toContain("alpha.ts")
    expect(colour("Could not list files")).toEqual(theme.error.toInts())
    prompt.mockInput.pressEnter()
    const waiting = await prompt.lines()
    expect(waiting[row]).toContain("Finding files...")
    expect(waiting.toSpliced(row, 1)).toEqual(failed.toSpliced(row, 1))
    expect(waiting.join("\n")).not.toContain("Retry")
    expect(colour("Finding files...")).toEqual(theme.textMuted.toInts())
    const reread = prompt.reads.get("am")!
    prompt.mockInput.pressEnter()
    prompt.mockInput.pressTab()
    await prompt.mockMouse.click(retry.x, retry.y)
    expect(await prompt.lines()).toEqual(waiting)
    expect(prompt.reads.get("am")).toBe(reread)
    reread.resolve(["ample.ts"])
    expect((await prompt.lines()).join("\n")).toContain("ample.ts")
    expect(prompt.submitted).toEqual([])
  } finally { prompt.renderer.destroy() }
})

test("typing on after a failed query keeps the row while the next query is read, and sends nothing until Escape closes it", async () => {
  const prompt = await openPicker()
  try {
    await prompt.lines()
    await typeAsHuman(prompt.mockInput, "m")
    await prompt.lines()
    prompt.reads.get("am")!.reject(new Error("disk is gone"))
    const failed = await prompt.lines()
    const row = failed.findIndex((line) => line.includes("Could not list files"))
    await typeAsHuman(prompt.mockInput, "p")
    const waiting = await prompt.lines()
    expect(waiting[row]).toContain("Finding files...")
    expect(waiting.toSpliced(row, 1).map((line) => line.replace("@amp", "@am "))).toEqual(failed.toSpliced(row, 1))
    prompt.mockInput.pressEnter()
    prompt.mockInput.pressTab()
    await prompt.mockMouse.click(6, row)
    expect(await prompt.lines()).toEqual(waiting)
    expect(prompt.submitted).toEqual([])
    prompt.reads.get("amp")!.resolve(["ample.ts"])
    expect((await prompt.lines()).join("\n")).toMatch(/ample\.ts/)
    await typeAsHuman(prompt.mockInput, "x")
    await prompt.lines()
    prompt.reads.get("ampx")!.reject(new Error("disk is gone"))
    await prompt.lines()
    await typeAsHuman(prompt.mockInput, "y")
    expect((await prompt.lines()).join("\n")).toContain("Finding files...")
    prompt.mockInput.pressEscape()
    // A lone escape byte is a key only after the parser's wait for a longer sequence.
    await Bun.sleep(30)
    expect((await prompt.lines()).join("\n")).not.toContain("Finding files...")
    prompt.mockInput.pressEnter()
    await prompt.lines()
    expect(prompt.submitted).toEqual(["@ampxy"])
  } finally { prompt.renderer.destroy() }
})
