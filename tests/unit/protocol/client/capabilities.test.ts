import { describe, expect, test } from "bun:test"

import { CAPABILITIES_DETAIL, everyProviderOff } from "../../../../src/protocol/client/capabilities.js"
import { moduleProtocolRows } from "../../../../src/orchestration/module-contract/module-catalog.js"
import { SHIPPED_MODULES } from "../../../../scripts/shipped-modules.js"

describe("the capability reading", () => {
  test("knows when the selection leaves no model provider on", () => {
    expect(everyProviderOff({ modules: moduleProtocolRows(["web-chatgpt", "web", "bash"], SHIPPED_MODULES) })).toBe(true)
    expect(everyProviderOff({ modules: moduleProtocolRows(["provider-chatgpt"], SHIPPED_MODULES) })).toBe(false)
  })
})

test("the Capabilities entry says that a change applies to every project, since the selection is account-wide", () => {
  expect(CAPABILITIES_DETAIL).toContain("every project")
  expect(CAPABILITIES_DETAIL).not.toContain("this project")
})
