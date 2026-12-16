import { describe, expect, test } from "bun:test"

import { catalogSummary } from "./command-choices.js"

describe("catalogSummary", () => {
  test("names the count of commands with its plural, and nothing for an empty list", () => {
    const papercuts = { id: "papercuts", title: "Papercuts", description: "Log a papercut", aliases: ["record", "paper"] }
    expect(catalogSummary([papercuts])).toBe("Type to search 1 command")
    expect(catalogSummary([papercuts, { ...papercuts, id: "fork", aliases: [] }])).toBe("Type to search 2 commands")
    expect(catalogSummary([])).toBeUndefined()
  })
})
