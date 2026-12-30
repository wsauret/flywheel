import { describe, expect, it } from "bun:test"
import { usageAccounts } from "../../tui/usage-fixtures.js"
import { createUsageLedgerWatch, usageHeldFrom, usageResetWaits, usageStatusLine, type UsageReadFailure } from "../../../../src/protocol/modules/subscription-usage.js"

const asOf = new Date().setHours(16, 16, 0, 0)
const time = new Date(asOf).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
const line = (loading: boolean, shown: number | undefined, failure?: UsageReadFailure) => usageStatusLine({ loading, asOf: shown, failure, waiting: "Fetching usage...", ellipsis: "..." })

describe("usageStatusLine", () => {
  it("gives the reading's time while idle and says when it updates", () => {
    expect(line(false, asOf)).toEqual({ text: `As of ${time}`, tone: "muted" })
    expect(line(true, asOf)).toEqual({ text: "Updating...", tone: "muted" })
    expect(line(true, undefined)).toEqual({ text: "Fetching usage...", tone: "muted" })
  })

  it("keeps the reading's time beside a delay or a failed refresh, and warns only for a failure", () => {
    expect(line(false, asOf, { kind: "delayed" })).toEqual({ text: `As of ${time} · update delayed`, tone: "muted" })
    expect(line(false, asOf, { kind: "failed", cause: "provider check failed" })).toEqual({ text: `As of ${time} · refresh failed`, tone: "warning" })
    expect(line(true, asOf, { kind: "failed", cause: "provider check failed" })).toEqual({ text: "Updating...", tone: "muted" })
  })

  it("without a reading, keeps waiting through a delay and gives a failure's first line for the body", () => {
    expect(line(false, undefined, { kind: "delayed" })).toEqual({ text: "Fetching usage...", tone: "muted" })
    expect(line(false, undefined, { kind: "failed", cause: "Usage ledger is locked\n    at read (ledger.ts:1)" })).toEqual({ text: "Could not read usage", tone: "warning", detail: "Usage ledger is locked" })
  })
})

describe("a held accounts reading", () => {
  const [source] = usageAccounts.sources
  if (source?.kind !== "subscription" || source.observation.state !== "supported") throw new Error("Expected a supported subscription")
  const checking = { ...source, observation: { ...source.observation, checking: true as const, observedAtMs: asOf - 7_200_000 } }

  it("states the time that it holds from, and that its update is delayed", () => {
    expect(usageHeldFrom(usageAccounts)).toBeUndefined()
    expect(usageHeldFrom({ ...usageAccounts, ledgerHeldFrom: 5 })).toBe(5)
    const heldFrom = usageHeldFrom({ ...usageAccounts, ledgerHeldFrom: asOf - 3_600_000, sources: [checking] })
    expect(heldFrom).toBe(asOf - 7_200_000)
    const held = new Date(asOf - 7_200_000).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })
    const input = { loading: false, asOf, heldFrom, failure: undefined, waiting: "", ellipsis: "..." as const }
    expect(usageStatusLine(input)).toEqual({ text: `As of ${held} · update delayed`, tone: "muted" })
    expect(usageStatusLine({ ...input, failure: { kind: "failed", cause: "down" } })).toEqual({ text: `As of ${held} · refresh failed`, tone: "warning" })
    expect(usageStatusLine({ ...input, loading: true }).text).toBe("Updating...")
  })

  it("names the day of a time that is not of today", () => {
    const heldFrom = new Date(asOf).setDate(new Date(asOf).getDate() - 3)
    const day = new Date(heldFrom).toLocaleDateString(undefined, { month: "short", day: "numeric" })
    expect(usageStatusLine({ loading: false, asOf, heldFrom, failure: undefined, waiting: "", ellipsis: "..." }).text).toBe(`As of ${day}, ${time} · update delayed`)
  })

  it("holds the reset of an unconfirmed reading, or of one that the ledger did not give", () => {
    expect(usageResetWaits(usageAccounts, source)).toBe(false)
    expect(usageResetWaits(usageAccounts, checking)).toBe(true)
    expect(usageResetWaits({ ...usageAccounts, authorityIncarnation: "unavailable" }, source)).toBe(true)
  })
})

describe("the ledger watch", () => {
  const up = { profileId: "profile", authorityIncarnation: "authority", revision: 4, generation: 2, asOf }
  const down = { ...up, authorityIncarnation: "unavailable", revision: 0 }

  it("asks for one read for each move of the ledger", () => {
    const watch = createUsageLedgerWatch()
    expect(watch.asksRead(up, { ...up, asOf: 0 })).toBe(false)
    expect(watch.asksRead({ ...up, revision: 5 }, up)).toBe(true)
  })

  it("asks for one read when a provider check ends, also when the check recorded nothing", () => {
    const watch = createUsageLedgerWatch()
    const checking = { ...up, checking: true as const }
    expect(watch.asksRead(checking, checking)).toBe(false)
    expect(watch.asksRead(up, checking)).toBe(true)
    expect(watch.asksRead(up, up)).toBe(false)
  })

  it("leaves a failed read alone while the ledger is down, and reads once each time that it is back", () => {
    const watch = createUsageLedgerWatch()
    expect(watch.asksRead(down, up)).toBe(true)
    for (let outage = 0; outage < 2; outage++) {
      expect(watch.asksRead(down, undefined)).toBe(false)
      expect(watch.asksRead(up, undefined)).toBe(true)
      expect(watch.asksRead(up, undefined)).toBe(false)
    }
  })

  it("leaves a failure that the ledger does not explain, also when the ledger moves", () => {
    const watch = createUsageLedgerWatch()
    expect(watch.asksRead(up, undefined)).toBe(false)
    expect(watch.asksRead({ ...up, revision: 5 }, undefined)).toBe(false)
  })
})
