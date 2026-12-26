import { expect, test } from "bun:test"
import { refreshReasons, type RefreshReason } from "../../../../../src/orchestration/modules/cloud-machines/image/refresh-rule.js"

const HOUR = 3_600_000
const MIB = 1_024 * 1_024
const image = { inputs: { setupScript: "s", dependencyFiles: "d", runtime: "1.4.4", commit: "c" }, builtAt: 0 }
const project = { setupScript: "s", dependencyFiles: "d", runtime: "1.4.4", difference: { bytes: 5 * MIB, commits: 50 } }

test.each<[string, Partial<typeof project>, number, readonly RefreshReason[]]>([
  ["everything at its limit fits", {}, 72 * HOUR, []],
  ["another setup script", { setupScript: "x" }, 0, ["setup-script"]],
  ["other dependency files", { dependencyFiles: "x" }, 0, ["dependency-files"]],
  ["another pinned runtime", { runtime: "1.4.5" }, 0, ["runtime"]],
  ["over 5 MB", { difference: { bytes: 5 * MIB + 1, commits: 0 } }, 0, ["bytes"]],
  ["over 50 commits", { difference: { bytes: 0, commits: 51 } }, 0, ["commits"]],
  ["older than 72 hours", {}, 72 * HOUR + 1, ["age"]],
  ["several at once", { setupScript: "x", difference: { bytes: 0, commits: 51 } }, 0, ["setup-script", "commits"]],
])("%s", (_name, change, now, reasons) => {
  expect(refreshReasons(image, { ...project, ...change }, now)).toEqual(reasons)
})
