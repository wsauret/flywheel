import { expect, test } from "bun:test"
import { refreshReasons, type RefreshReason } from "../../../../../src/orchestration/modules/cloud-agents/image/refresh-rule.js"

const image = { setupScript: "s", dependencyFiles: "d", recipe: "r", commit: "c", head: "head-1" }

test.each<[string, Partial<typeof image>, readonly RefreshReason[]]>([
  ["new files and another head", { commit: "next", head: "head-2" }, []],
  ["another setup script", { setupScript: "x" }, ["setup-script"]],
  ["other dependency files", { dependencyFiles: "x" }, ["dependency-files"]],
  ["a release that makes machines in another way", { recipe: "x" }, ["recipe"]],
  ["several at once", { setupScript: "x", recipe: "y" }, ["setup-script", "recipe"]],
])("%s", (_name, change, reasons) => {
  expect(refreshReasons(image, { ...image, ...change })).toEqual(reasons)
})
