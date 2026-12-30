import assert from "node:assert/strict"
import { test } from "node:test"
import { machineTitle } from "./machine-title.js"

test("only a source run's label splits into dev and its host", () => {
  for (const [label, expected] of [
    ["dev (Studio)", { name: "dev", host: "Studio" }],
    ["dev (Studio (2))", { name: "dev", host: "Studio (2)" }],
    ["Studio", { name: "Studio" }],
    ["Studio (2)", { name: "Studio (2)" }],
    ["dev", { name: "dev" }],
    ["dev ()", { name: "dev ()" }],
  ] as const) assert.deepEqual(machineTitle(label), expected)
})
