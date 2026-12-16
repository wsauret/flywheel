import { expect, test } from "bun:test"
import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { createCommandUsageProjection } from "../../../../../../src/orchestration/app-service/definitions/commands/command-usage-projection.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()

test("command usage publishes and persists valid uses, then ranks them with summaries despite corrupt lines", () => {
  const file = join(temporaryDirectory("fw-command-usage-"), "command_usage.jsonl")
  const patches: unknown[] = []
  const projection = createCommandUsageProjection({ filePath: file, publish: (patch) => patches.push(patch) })
  expect(projection.record("ship")).toBe(true)
  expect(projection.record("ship")).toBe(true)
  expect(projection.record("no spaces here")).toBe(false)
  expect(projection.view()).toEqual({ uses: [{ name: "ship", count: 2 }] })
  expect(patches).toEqual([
    { cursor: { scope: "workspace", domain: "commandUsage" }, payload: { kind: "commandUsage.changed", usage: { uses: [{ name: "ship", count: 1 }] } } },
    { cursor: { scope: "workspace", domain: "commandUsage" }, payload: { kind: "commandUsage.changed", usage: { uses: [{ name: "ship", count: 2 }] } } },
  ])
  expect(readFileSync(file, "utf-8")).toBe('"ship"\n"ship"\n')
  projection.dispose()

  appendFileSync(file, '{"model":4,"ship":1}\nnot json\n"bad token!"\n{"deep":0}\n"workflow:debug"\n')
  const reopened = createCommandUsageProjection({ filePath: file, publish: () => {} })
  expect(reopened.view()).toEqual({ uses: [{ name: "model", count: 4 }, { name: "ship", count: 3 }, { name: "workflow:debug", count: 1 }] })
  reopened.dispose()
})
