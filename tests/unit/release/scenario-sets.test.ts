import { describe, expect, test } from "bun:test"

import { MEASURED_REPS, measuresAccountService, missingRequiredMetrics, parseScenarioSet, repRoles, scenarioRows } from "../../release/lib/scenario-sets.js"

describe("release performance scenario sets", () => {
  test("the everyday startup set preserves the A/B startup rows, local and remote, and adds candidate-only summary performance", () => {
    expect(scenarioRows("startup").map((row) => [row.name, row.reps, row.withFixture])).toEqual([
      ["startup-empty", MEASURED_REPS, false],
      ["startup-large", MEASURED_REPS, true],
      ["remote-attach", MEASURED_REPS, false],
      ["session-summary", 1, false],
    ])
    expect(scenarioRows("startup", "baseline").map((row) => row.name)).toEqual(["startup-empty", "startup-large", "remote-attach"])
    expect(scenarioRows("startup", "candidate").map((row) => row.name)).toEqual(["startup-empty", "startup-large", "remote-attach", "session-summary"])
    expect(scenarioRows("startup", "candidate", "remote-attach").map(row => row.name)).toEqual(["remote-attach"])
  })

  test("the release set starts with the startup scenarios and adds every ceiling-bound scenario", () => {
    const rows = scenarioRows("release")
    expect(rows.map((row) => row.name)).toEqual([
      "startup-empty",
      "startup-large",
      "remote-attach",
      "session-summary",
      "session-modal",
      "runner-reconciliation",
      "scroll",
      "parallel-sessions",
      "executor-responsiveness",
    ])
    expect(rows.find((row) => row.name === "scroll")?.reps).toBe(1)
    const baseline = scenarioRows("release", "baseline").map((row) => row.name)
    expect(baseline).not.toContain("parallel-sessions")
    expect(baseline).not.toContain("executor-responsiveness")
  })

  test("both binaries take turns in each rep, and the order flips every rep", () => {
    const rows = scenarioRows("startup")
    const [startupEmpty] = rows
    const summary = rows.find((row) => row.name === "session-summary")
    if (startupEmpty === undefined || summary === undefined) throw new Error("the startup set lost a row")
    expect([1, 2, 3].map((rep) => repRoles(startupEmpty, rep, true))).toEqual([["candidate", "baseline"], ["baseline", "candidate"], ["candidate", "baseline"]])
    expect(repRoles(startupEmpty, 2, false)).toEqual(["candidate"])
    expect(repRoles(summary, 2, true)).toEqual(["candidate"])
  })

  test("a row with required metrics names each one its run left absent or not finite", () => {
    const row = scenarioRows("release", "candidate").find((candidate) => candidate.name === "executor-responsiveness")
    if (row === undefined) throw new Error("the release set has no executor-responsiveness row")
    const required = row.requiredMetrics?.("darwin") ?? []
    const complete = Object.fromEntries(required.map((metric) => [metric, 1]))
    expect(missingRequiredMetrics(row, complete, "darwin")).toEqual([])
    expect(missingRequiredMetrics(row, { ...complete, "executorResponsiveness.maxLagMs": Number.NaN }, "darwin")).toEqual(["executorResponsiveness.maxLagMs"])
    const { "executorResponsiveness.capacityMacosBatchMs": _macosOnly, ...withoutMacos } = complete
    expect(missingRequiredMetrics(row, withoutMacos, "darwin")).toEqual(["executorResponsiveness.capacityMacosBatchMs"])
    expect(missingRequiredMetrics(row, withoutMacos, "linux")).toEqual([])
    const unrequired = scenarioRows("release").find((candidate) => candidate.name === "scroll")
    if (unrequired === undefined) throw new Error("the release set has no scroll row")
    expect(missingRequiredMetrics(unrequired, {}, "darwin")).toEqual([])
  })

  test("a remote attach run must report every metric", () => {
    const row = scenarioRows("startup").find((candidate) => candidate.name === "remote-attach")
    if (row === undefined) throw new Error("the startup set has no remote-attach row")
    expect(missingRequiredMetrics(row, {}, "darwin")).toEqual(["remoteAttach.pickerMs", "remoteAttach.firstFrameMs", "remoteAttach.readyMs"])
  })

  test("the account service is measured only for a release-set candidate", () => {
    expect(measuresAccountService("release", "candidate")).toBe(true)
    expect(measuresAccountService("release", "baseline")).toBe(false)
    expect(measuresAccountService("startup", "candidate")).toBe(false)
  })

  test("--set accepts only the two named sets", () => {
    expect(parseScenarioSet("startup")).toBe("startup")
    expect(parseScenarioSet("release")).toBe("release")
    expect(() => parseScenarioSet("all")).toThrow("--set must be startup or release")
    expect(() => parseScenarioSet(undefined)).toThrow()
  })
})
