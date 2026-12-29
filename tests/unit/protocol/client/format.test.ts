import { describe, expect, test } from "bun:test"

import { chatScopeChoices, formatAutoDeleteSessionDays, formatClock, formatDateTime, formatMoment, formatTimeAgo, parseAutoDeleteSessionDays, projectNameOf, settingScopeMark } from "../../../../src/protocol/client/format.js"

test("the active profile mark follows the selected chat scope, not the profile name", () => {
  expect(chatScopeChoices(undefined)).toEqual([{ scope: { kind: "defaults" }, label: "New sessions" }])
  expect(chatScopeChoices("current")).toEqual([
    { scope: { kind: "session", sessionId: "current" }, label: "This session" },
    { scope: { kind: "defaults" }, label: "New sessions" },
    { scope: { kind: "defaults-and-session", sessionId: "current" }, label: "Both" },
  ])
  const names = { profile: "Home", project: "flywheel" }
  expect(settingScopeMark("chat", names)).toBe("New sessions")
  expect(settingScopeMark("chat", names, "session")).toBe("This session")
  expect(settingScopeMark("chat", names, "defaults-and-session")).toBe("Both")
  expect(settingScopeMark("profile", names, "session")).toBe("Home")
  expect(settingScopeMark("project", names, "session")).toBe("flywheel")
  expect(settingScopeMark("account", names, "session")).toBeUndefined()
})

test("automatic deletion reads as Off, one day, or plural days", () => {
  expect(formatAutoDeleteSessionDays(0)).toBe("Off")
  expect(formatAutoDeleteSessionDays(1)).toBe("1 day")
  expect(formatAutoDeleteSessionDays(14)).toBe("14 days")
})

test("the header clock keeps its width while seconds pass", () => {
  expect([1_000, 9_999, 10_000, 59_999].map(formatClock)).toEqual(["01s", "09s", "10s", "59s"])
  expect([60_000, 189_000, 190_000].map(formatClock)).toEqual(["1m 00s", "3m 09s", "3m 10s"])
  expect([3_609_000, 7_810_000].map(formatClock)).toEqual(["1h 00m 09s", "2h 10m 10s"])
})

describe("parseAutoDeleteSessionDays", () => {
  test("accepts Off, zero, whole days, and every displayed reading", () => {
    for (const [draft, value] of [["Off", 0], ["0", 0], ["14", 14], ["14 days", 14], ["1 day", 1]] as const) {
      expect(parseAutoDeleteSessionDays(draft)).toEqual({ value })
    }
  })

  test("refuses fractions, negative days, and an empty draft", () => {
    for (const draft of ["1.5", "-1", ""]) {
      expect(parseAutoDeleteSessionDays(draft)).toEqual({ problem: "Enter a whole number of days, or Off." })
    }
  })
})

test("session times use compact durations, then the local calendar date at a week", () => {
  const now = new Date(2026, 11, 10, 12).getTime()
  const minutesAgo = (minutes: number) => formatTimeAgo(now - minutes * 60_000, now)
  expect([-1, 0, 4, 60 * 14, 60 * 48, 60 * 24 * 7].map(minutesAgo)).toEqual(["now", "now", "4m", "14h", "2d", "Dec 3"])
  expect(formatTimeAgo(Number.NaN, now)).toBe("")
})

describe("formatDateTime", () => {
  const now = new Date(2026, 8, 6, 20, 0).getTime()

  test("reads as a short date and a 24-hour clock to the minute, in local time", () => {
    expect(formatDateTime(new Date(2026, 8, 6, 17, 21, 43).getTime(), now)).toBe("Sep 6, 17:21")
    expect(formatDateTime(new Date(2026, 0, 3, 9, 5).getTime(), now)).toBe("Jan 3, 09:05")
    expect(formatDateTime(new Date(2026, 11, 31, 0, 0).getTime(), now)).toBe("Dec 31, 00:00")
  })

  test("names the year only when it is not this year", () => {
    expect(formatDateTime(new Date(2025, 8, 6, 17, 21).getTime(), now)).toBe("Sep 6, 2025, 17:21")
  })

  test("a moment gives the clock alone today, and the date for another day", () => {
    expect(formatMoment(new Date(2026, 8, 6, 23, 59, 59).getTime(), now)).toBe("23:59")
    expect(formatMoment(new Date(2026, 8, 7, 0, 7).getTime(), now)).toBe("Sep 7, 00:07")
  })
})

test.each([
  ["/Users/me/code/flywheel", "flywheel"],
  ["/srv/app/", "app"],
  ["C:\\work\\tool", "tool"],
  ["/", "/"],
])("the project at %s is named %s", (root, name) => {
  expect(projectNameOf(root)).toBe(name)
})
