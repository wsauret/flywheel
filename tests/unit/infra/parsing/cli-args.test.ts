import { describe, expect, test } from "bun:test"
import { CliArgsError, parseArgsResult, parseTimeInput, requiredValue } from "../../../../src/infra/parsing/cli-args.js"
import { parseArgs as parseEventSearchArgs, eventSearchUsage } from "../../../../src/cli/events/event-search-args.js"

describe("cli args errors-as-values", () => {
  test("parseArgsResult returns the parsed value on success", () => {
    expect(parseArgsResult(() => requiredValue(["x"], 0, "--flag"))).toEqual({ ok: true, options: "x" })
  })

  test("parseArgsResult surfaces a CliArgsError thrown by a helper as a typed value, not a throw", () => {
    const result = parseArgsResult(() => requiredValue([], 0, "--flag"))
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected a parse failure")
    expect(result.error._tag).toBe("CliArgsError")
    expect(result.error.message).toBe("--flag requires a value")
  })

  test("parseArgsResult lets a non-CliArgsError escape as a real bug", () => {
    expect(() => parseArgsResult(() => { throw new TypeError("boom") })).toThrow("boom")
  })

  test("requiredValue and parseTimeInput throw the tagged CliArgsError", () => {
    expect(() => requiredValue([], 0, "--flag")).toThrow(CliArgsError)
    expect(() => parseTimeInput("not-a-date", "--since")).toThrow(CliArgsError)
  })

  test("event-search parseArgs returns parsed options for valid argv", () => {
    const result = parseEventSearchArgs(["--session", "abc", "--limit", "5", "pattern"])
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error("expected a parsed result")
    expect(result.options.sessionId).toBe("abc")
    expect(result.options.limit).toBe(5)
    expect(result.options.pattern).toBe("pattern")
    expect(result.options.timeoutSeconds).toBe(30)
  })

  test("event-search parseArgs bounds --timeout to one minute", () => {
    const accepted = parseEventSearchArgs(["--timeout", "60"])
    expect(accepted.ok && accepted.options.timeoutSeconds).toBe(60)
    for (const value of ["0", "61"]) {
      const rejected = parseEventSearchArgs(["--timeout", value])
      expect(!rejected.ok && rejected.error.message).toBe("--timeout must be between 1 and 60 seconds")
    }
  })

  test("event-search parseArgs rejects the root-owned --project-root option", () => {
    const result = parseEventSearchArgs(["--project-root", "/scratch/sandbox"])
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected a parse failure")
    expect(result.error.message).toBe("Unknown option: --project-root")
  })

  test("event-search parseArgs rejects the retired --base-dir spelling", () => {
    const result = parseEventSearchArgs(["--base-dir", "/scratch/sandbox"])
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected a parse failure")
    expect(result.error.message).toBe("Unknown option: --base-dir")
  })

  test("event-search parseArgs returns a typed parse error for an unknown flag", () => {
    const result = parseEventSearchArgs(["--nope"])
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected a parse failure")
    expect(result.error.message).toBe("Unknown option: --nope")
  })

  test("event-search parseArgs returns a typed parse error for a flag missing its value", () => {
    const result = parseEventSearchArgs(["--limit"])
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected a parse failure")
    expect(result.error.message).toContain("--limit requires a value")
  })

  test("event-search parseArgs accepts only decimal digits for integer flags", () => {
    for (const flag of ["--limit", "-n", "--after", "--around", "-C", "--context", "--timeout"]) {
      expect(parseEventSearchArgs([flag, "12"]).ok).toBe(true)
      for (const value of ["1e0", "0x1", " 1", "1 ", "1.0", "+1", "-1"]) {
        const rejected = parseEventSearchArgs([flag, value])
        expect(!rejected.ok && rejected.error.message).toBe(`${flag} requires a non-negative integer`)
      }
    }
  })

  test("event-search parseArgs refuses the filters --gaps ignores and names the ones it takes", () => {
    const accepted = parseEventSearchArgs(["--gaps", "--session", "s", "--request", "r", "--since", "1", "--until", "2", "--json"])
    expect(accepted.ok).toBe(true)
    const filters = "its only filters are --session, --request, --since, and --until"
    for (const [argv, ignored] of [
      [["--gaps", "stall"], "a pattern"],
      [["--gaps", "-t", "log.info"], "--type"],
      [["--gaps", "--actor", "provider"], "--actor"],
      [["--gaps", "--errors"], "--errors"],
      [["--gaps", "--after", "5"], "--after"],
      [["--gaps", "--around", "5", "-C", "2"], "--around or --context"],
      [["--gaps", "-n", "2", "stall"], "a pattern or --limit"],
    ] as const) {
      const rejected = parseEventSearchArgs([...argv])
      expect(!rejected.ok && rejected.error.message).toBe(`--gaps does not take ${ignored}; ${filters}.`)
    }
  })

  test("event-search parseArgs refuses the options --list-types ignores", () => {
    const filters = "its only filters are --session, --type, --actor, --since, --until, --after, --around, and --context"
    for (const [argv, ignored] of [
      [["--list-types", "--limit", "5"], "--limit"],
      [["--list-types", "-n", "5"], "--limit"],
      [["--list-types", "--errors", "--request", "r", "x"], "a pattern, --errors, or --request"],
    ] as const) {
      const rejected = parseEventSearchArgs([...argv])
      expect(!rejected.ok && rejected.error.message).toBe(`--list-types does not take ${ignored}; ${filters}.`)
    }
  })

  test("event-search parseArgs reads every argument after -- as the pattern", () => {
    const result = parseEventSearchArgs(["--json", "--", "--limit", "5"])
    expect(result.ok && result.options.pattern).toBe("--limit 5")
    expect(result.ok && result.options.limit).toBe(80)
  })

  test("event-search usage states how -- ends options and what --gaps and --list-types take", () => {
    const usage = eventSearchUsage()
    expect(usage).toContain("every later argument is the pattern; later options are not read")
    expect(usage).toContain("Takes only --session, --request, --since, --until, and --json.")
    expect(usage).toContain("Takes only --session, --type, --actor, --since, --until, --after, --around, -C, and --json.")
  })

  test("event-search usage documents the canonical installed command", () => {
    expect(eventSearchUsage()).toContain("flywheel events search")
    expect(eventSearchUsage()).toContain("Recover a missed background result before rerunning work")
    expect(eventSearchUsage()).toContain("--type subagent.completed")
    expect(eventSearchUsage()).toContain("--type handoff.written")
    expect(eventSearchUsage()).toContain("--type chat.entries.appended")
    expect(eventSearchUsage()).not.toContain("events:search")
    expect(eventSearchUsage()).not.toContain("bun run")
  })
})
