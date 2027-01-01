import { expect, test } from "bun:test"
import { added, EDITED, frame, open } from "./_fixtures.js"

test("a warning leaves navigation available and shows its cause under help", async () => {
  const warning = "Some Git changes could not be isolated to this session."
  using review = await open([EDITED], { width: 160, transport: {
    files: async () => ({ ok: true, value: { ...frame([EDITED]), warnings: [warning] } }),
  } })
  expect(review.lines().find(line => line.includes("q close"))).toMatch(/tab files.*\? warnings/)
  await review.press("?")
  expect(review.text()).toContain(warning)
})

test("a lazy folder that does not match the filter leaves no fork in the file list", async () => {
  const app = added("src/app/a.ts", 1)
  using review = await open([app], { width: 160, transport: {
    files: async () => ({ ok: true, value: { ...frame([app]), repositories: [{ id: "repo", label: "app", files: [app], folders: [{ id: "lazy", path: "src/generated", files: 101 }], cut: false }] } }),
  } })
  await review.press("/", "a", "p", "p")
  expect(review.model.list.rows().map(row => row.name)).toEqual(["src/app", "a.ts"])
})
