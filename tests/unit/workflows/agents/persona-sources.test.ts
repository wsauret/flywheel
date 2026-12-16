import { describe, expect, test } from "bun:test"

import { loadPersonaSources } from "../../../../src/workflows/agents/persona-sources.js"

describe("persona sources", () => {
  test("publishes persona files under relative paths", () => {
    const agents = loadPersonaSources()

    expect(agents["explorer.md"]).toContain("name: explorer")
    expect(Object.keys(agents).every((path) => !path.startsWith("/"))).toBe(true)
  })
})
