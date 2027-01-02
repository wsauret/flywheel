import { expect, test } from "bun:test"
import { added, EDITED, frame, open } from "./_fixtures.js"

test("a warning leaves navigation available and shows its cause under help", async () => {
  const warning = "Git could not read app."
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
    files: async () => ({ ok: true, value: { ...frame([app]), repositories: [{ id: "repo", label: "app", files: [app], folders: [{ id: "lazy", path: "src/generated", files: 101 }], others: [], cut: false }] } }),
  } })
  await review.press("/", "a", "p", "p")
  expect(review.model.list.rows().map(row => row.name)).toEqual(["src/app", "a.ts"])
})

test("files that other work also changed stand in their own group after the session's files, in no count", async () => {
  const [own, both] = [added("src/a.ts", 1), added("src/both.ts", 2)]
  using review = await open([own], { width: 160, transport: {
    files: async () => ({ ok: true, value: frame([own], "all", [both]) }),
    patch: async ({ fileId }) => ({ ok: true, value: { text: (fileId === both.id ? both : own).patch, cut: false } }),
  } })
  const list = () => review.model.list.rows().map(row => row.name)
  expect(list()).toEqual(["src", "a.ts", "Also changed by other work", "src", "both.ts"])
  expect(review.lines()[0]).toMatch(/1 file \+1 .*0\/1 viewed/)
  expect(review.text()).toContain("const v2 = 0")
  // The heading takes no cursor, and a folder folds in its own group only.
  await review.press("tab", "down", "enter")
  expect(list()).toEqual(["src", "a.ts", "Also changed by other work", "src"])
  await review.press("enter", "down", "enter")
  expect(review.model.currentPath()).toBe("src/both.ts")
  await review.press("v")
  expect(review.lines()[0]).toContain("0/1 viewed")
})

test.each([80, 100, 130, 160])("a review of only files that other work also changed claims no empty count at width %i", async (width) => {
  const both = added("src/both.ts", 2)
  using review = await open([], { width, transport: {
    files: async () => ({ ok: true, value: frame([], "all", [both]) }),
    patch: async () => ({ ok: true, value: { text: both.patch, cut: false } }),
  } })
  expect(review.lines()[0]).not.toMatch(/\b0 files|viewed|\+/)
  if (width >= 130) expect(review.lines()[0]).toContain("Also changed by other work: 1 file")
})
