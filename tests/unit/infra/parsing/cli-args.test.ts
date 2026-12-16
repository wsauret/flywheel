import { describe, expect, test } from "bun:test"
import { parseArgsResult } from "../../../../src/infra/parsing/cli-args.js"
import { parseArgs as parseEventSearchArgs, eventSearchUsage } from "../../../../src/cli/events/event-search-args.js"

describe("cli args errors-as-values", () => {
  test("parseArgsResult lets a non-CliArgsError escape as a real bug", () => {
    expect(() => parseArgsResult(() => { throw new TypeError("boom") })).toThrow("boom")
  })

  test("event-search reports an invalid timestamp as an argument error", () => {
    expect(parseEventSearchArgs(["--since", "not-a-date"])).toMatchObject({
      ok: false, error: { _tag: "CliArgsError", message: "--since requires epoch ms or an ISO 8601 timestamp" },
    })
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

  test("event-search parseArgs rejects the retired --base-dir spelling", () => {
    const result = parseEventSearchArgs(["--base-dir", "/scratch/sandbox"])
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected a parse failure")
    expect(result.error.message).toBe("Unknown option: --base-dir")
  })

  test("event-search parseArgs returns a typed parse error for a flag missing its value", () => {
    const result = parseEventSearchArgs(["--limit"])
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected a parse failure")
    expect(result.error._tag).toBe("CliArgsError")
    expect(result.error.message).toBe("--limit requires a value")
  })

  test("event-search parseArgs accepts only decimal digits for integer flags", () => {
    for (const flag of ["--limit", "-n", "--after", "--around", "-C", "--context", "--timeout"]) {
      const rejected = parseEventSearchArgs([flag, "1e0"])
      expect(!rejected.ok && rejected.error.message).toBe(`${flag} requires a non-negative integer`)
    }
    for (const value of ["0x1", " 1", "1 ", "1.0", "+1", "-1", "9007199254740992"]) {
      const rejected = parseEventSearchArgs(["--limit", value])
      expect(!rejected.ok && rejected.error.message).toBe("--limit requires a non-negative integer")
    }
  })

  test("event-search parseArgs accepts the supported options of each mode", () => {
    for (const argv of [
      ["--session", "s", "-t", "model.*", "--actor", "a", "--errors", "--regex", "--case-sensitive", "--latest", "--after", "3",
        "-n", "5", "--request", "r", "--since", "1", "--until", "2", "--show-gaps", "--json", "--timeout", "9", "x"],
      ["--session", "s", "--around", "5", "-C", "2", "x"],
      ["--count", "type", "--session", "s", "-t", "log.*", "--actor", "a", "--errors", "--regex", "--case-sensitive", "--request", "r",
        "--since", "1", "--until", "2", "--after", "3", "--json", "x"],
      ["--count", "actor", "--around", "5", "--context", "2"],
      ["--reconstruct", "r", "--session", "s", "--json", "--timeout", "9"],
      ["--gaps", "--session", "s", "--request", "r", "--since", "1", "--until", "2", "--json"],
      ["--list-types", "--session", "s", "-t", "log.*", "--actor", "a", "--since", "1", "--until", "2", "--after", "3", "--json"],
      ["--list-types", "--around", "5", "-C", "2"],
      ["--count", "--", "--gaps"],
    ]) {
      const result = parseEventSearchArgs(argv)
      expect(result.ok ? "ok" : result.error.message).toBe("ok")
    }
  })

  test("event-search parseArgs refuses each option the selected mode ignores and names the ones it takes", () => {
    const gaps = "--gaps takes only --session, --request, --since, --until, --json, and --timeout."
    const listTypes = "--list-types takes only --session, --type, --actor, --since, --until, --after, --around, -C, --json, and --timeout."
    const count = "--count takes only a pattern, --session, --type, --actor, --errors, --regex, --case-sensitive, --request, --since, --until, "
      + "--after, --around, -C, --json, and --timeout."
    const reconstruct = "--reconstruct takes only --session, --json, and --timeout."
    for (const [argv, message] of [
      [["--gaps", "stall"], `--gaps does not take a pattern; ${gaps}`],
      [["--gaps", "-t", "log.info"], `--gaps does not take -t; ${gaps}`],
      [["--gaps", "--around", "5", "--context", "2"], `--gaps does not take --around or --context; ${gaps}`],
      [["--gaps", "--latest", "--show-gaps"], `--gaps does not take --latest or --show-gaps; ${gaps}`],
      [["--list-types", "-n", "5"], `--list-types does not take -n; ${listTypes}`],
      [["--list-types", "--errors", "--request", "r", "x"], `--list-types does not take a pattern, --errors, or --request; ${listTypes}`],
      [["--list-types", "--latest", "--show-gaps", "--regex", "--case-sensitive"],
        `--list-types does not take --latest, --show-gaps, --regex, or --case-sensitive; ${listTypes}`],
      [["--count", "--limit", "5"], `--count does not take --limit; ${count}`],
      [["--count", "type", "--latest", "--show-gaps"], `--count does not take --latest or --show-gaps; ${count}`],
      [["--reconstruct", "r", "-s", "s", "x", "--request", "q"], `--reconstruct does not take a pattern or --request; ${reconstruct}`],
    ] as const) {
      const rejected = parseEventSearchArgs([...argv])
      expect(rejected.ok ? "ok" : rejected.error.message).toBe(message)
    }
  })

  test("event-search parseArgs refuses --include-snapshots, because no producer writes snapshot facts", () => {
    const rejected = parseEventSearchArgs(["--include-snapshots"])
    expect(rejected.ok ? "ok" : rejected.error.message).toBe("Unknown option: --include-snapshots")
  })

  test("event-search parseArgs refuses two modes, and --around with --after", () => {
    for (const [argv, message] of [
      [["--gaps", "--list-types"], "--gaps and --list-types cannot be combined; give one mode."],
      [["--count", "--reconstruct", "r"], "--count and --reconstruct cannot be combined; give one mode."],
      [["--list-types", "--count", "--gaps"], "--list-types, --count, and --gaps cannot be combined; give one mode."],
      [["--around", "5", "--after", "3"], "--around and --after cannot be combined."],
    ] as const) {
      const rejected = parseEventSearchArgs([...argv])
      expect(rejected.ok ? "ok" : rejected.error.message).toBe(message)
    }
  })

  test("event-search parseArgs lets --help win over a refused combination", () => {
    for (const argv of [["--gaps", "--list-types", "-h"], ["--count", "--limit", "5", "--help"]]) {
      const result = parseEventSearchArgs(argv)
      expect(result.ok && result.options.help).toBe(true)
    }
  })

  test("event-search parseArgs reads every argument after -- as the pattern", () => {
    const result = parseEventSearchArgs(["--json", "--", "--limit", "5"])
    expect(result.ok && result.options.pattern).toBe("--limit 5")
    expect(result.ok && result.options.limit).toBe(80)
  })

  test("event-search usage states how -- ends options and what each mode takes", () => {
    const usage = eventSearchUsage()
    expect(usage).toContain("every later argument is the pattern; later options are not read")
    expect(usage).toContain("Takes only --session, --request, --since, --until, --json, and --timeout.")
    expect(usage).toContain("Takes only --session, --type, --actor, --since, --until, --after, --around, -C, --json, and --timeout.")
    expect(usage).toContain("Takes only --session, --json, and --timeout.")
    expect(usage).toContain("Takes only a pattern, --session, --type, --actor, --errors, --regex, --case-sensitive, --request, --since, --until,")
  })

  test("event-search usage documents the canonical installed command", () => {
    const usage = eventSearchUsage()
    expect(usage).toContain("flywheel events search --session <sessionId> --request <requestId> --show-gaps")
    expect(usage).not.toContain("flywheel events search --request <requestId>")
    expect(usage).toContain("Recover a missed background result before rerunning work")
    expect(usage).toContain("--type subagent.completed")
    expect(usage).toContain("--type handoff.written")
    expect(usage).toContain("--type chat.entries.appended")
    expect(usage).not.toContain("events:search")
    expect(usage).not.toContain("bun run")
  })
})
