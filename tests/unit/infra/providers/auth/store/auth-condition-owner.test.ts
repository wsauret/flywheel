import { describe, expect, test } from "bun:test"
import { createAuthConditionOwner } from "../../../../../../src/infra/providers/auth/store/auth-condition-owner.js"

const directory = "/profiles/default"
const path = `${directory}/auth.json`

describe("auth condition owner", () => {
  test("clears transients on repair and admits only mutations for the current revision", () => {
    let observations = 0
    const owner = createAuthConditionOwner(() => { observations++ })
    const file = { kind: "malformed", scope: "file", authDirectory: directory, path, revision: "r1" } as const
    const provider = { kind: "malformed", scope: "provider", providerId: "anthropic_api", authDirectory: directory, revision: "r1" } as const
    const stale = { ...provider, providerId: "openai_api", revision: "r0" } as const
    const refused = { kind: "refused", category: "oversized", scope: "file", authDirectory: directory, path } as const

    const load = { revision: "r1", store: {}, credentialLineages: {}, dropped: [], diagnostics: [], conditions: [file] }
    owner.observeLoad(directory, load)
    owner.observeMutation([provider, stale, refused, refused])
    expect(owner.snapshot(directory)).toEqual([file, provider, refused])
    expect(observations).toBe(1)

    expect(owner.observeLoad(directory, load)).toBe(false)
    expect(owner.snapshot(directory)).toEqual([file, provider, refused])
    owner.observeLoad(directory, { ...load, revision: "r2", conditions: [] })
    owner.observeMutation([provider])
    expect(owner.snapshot(directory)).toEqual([])
    expect(observations).toBe(1)

    const current = { ...provider, revision: "r2" }
    owner.observeMutation([current])
    expect(owner.snapshot(directory)).toEqual([current])
    expect(observations).toBe(2)
    owner.remove(directory)
    expect(owner.snapshot(directory)).toEqual([])
  })
})
