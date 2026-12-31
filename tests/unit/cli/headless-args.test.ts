import { describe, expect, it } from "bun:test"
import { HEADLESS_USAGE, headlessChatAttaches, headlessAuthProfile, headlessAuthSnapshot, headlessDeadlineSeconds, headlessDisabledTools, headlessEffort, headlessModel, headlessSystemPrompt, headlessTask, needsHeadlessUsage } from "../../../src/cli/headless-args.js"

describe("headless CLI args", () => {
  it("reads ACP chat with its auth and tool selection", () => {
    const argv = ["--headless", "--acp", "--auth-profile", "benchmark", "--auth-snapshot=/private/auth.json", "--disable-tool", "web"]
    expect(needsHeadlessUsage(argv)).toBe(false)
    expect(headlessAuthProfile(argv)).toBe("benchmark")
    expect(headlessAuthSnapshot(argv)).toBe("/private/auth.json")
    expect(headlessDisabledTools(argv)).toEqual(["web"])
  })

  it("attaches only an attended chat with the account's tools and credentials to the account service", () => {
    expect(headlessChatAttaches(["--headless"])).toBe(true)
    expect(headlessChatAttaches(["--headless", "--acp"])).toBe(true)
    expect(headlessChatAttaches(["--headless", "--auth-profile", "Work"])).toBe(true)
    for (const own of [["--unattended"], ["--auth-snapshot", "/private/auth.json"], ["--auth-snapshot=/private/auth.json"], ["--disable-tool", "web"], ["--disable-tool=web"]]) {
      expect(headlessChatAttaches(["--headless", ...own])).toBe(false)
      expect(headlessChatAttaches(["--headless", "--acp", ...own])).toBe(false)
    }
    expect(headlessChatAttaches(["--headless", "--task", "x"])).toBe(false)
  })

  it("distinguishes direct task text from a chat without asking for usage", () => {
    const task = ["--headless", "--task", "write run.py"]
    expect(needsHeadlessUsage(task)).toBe(false)
    expect(headlessTask(task)).toBe("write run.py")
    expect(headlessTask(["--headless", "--task=write run.py"])).toBe("write run.py")
    expect(headlessTask(["--headless"])).toBeUndefined()
    expect(needsHeadlessUsage(["--headless"])).toBe(false)
  })

  it("parses the direct-task model and effort overrides in both forms", () => {
    expect(headlessModel(["--headless", "--task", "x", "--model", "gpt-6-1-sol"])).toBe("gpt-6.1-sol")
    expect(headlessModel(["--headless", "--task=x", "--model=claude-fable-5-1"])).toBe("claude-fable-5.1")
    expect(headlessModel(["--headless", "--task", "x"])).toBeUndefined()
    expect(headlessEffort(["--headless", "--task", "x", "--model=gpt-6.1-sol", "--effort", "low"])).toBe("low")
    expect(headlessEffort(["--headless", "--task", "x", "--model=gpt-6.1-sol"])).toBeUndefined()
  })

  it("refuses an effort that no request can state, and takes any spelling of a known one", () => {
    const effort = (value: string) => headlessEffort(["--headless", "--task", "x", "--model=gpt-6.1-sol", `--effort=${value}`])
    expect(effort(" High ")).toBe("high")
    expect(effort("off")).toBe("off")
    for (const typo of ["hihg", "extreme"]) expect(() => effort(typo)).toThrow("--effort must be one of off, low, medium, high, xhigh, max, ultra, adaptive")
  })

  it("parses repeatable disabled tools and rejects duplicate exclusions", () => {
    expect(headlessDisabledTools(["--headless", "--task=x", "--disable-tool", "web", "--disable-tool=read"])).toEqual(["web", "read"])
    expect(() => headlessDisabledTools(["--headless", "--task=x", "--disable-tool=web", "--disable-tool", "web"])).toThrow("must not contain duplicates")
  })

  it("preserves a multiline system prompt and rejects repeated overrides", () => {
    expect(headlessSystemPrompt(["--headless", "--task=x", "--system-prompt", "custom\nprompt"])).toBe("custom\nprompt")
    expect(headlessSystemPrompt(["--headless", "--task=x", "--system-prompt=custom"])).toBe("custom")
    expect(() => headlessSystemPrompt(["--headless", "--task=x", "--system-prompt=a", "--system-prompt", "b"])).toThrow("must not be repeated")
  })

  it("parses a positive finite deadline for direct tasks", () => {
    expect(headlessDeadlineSeconds(["--headless", "--task", "x", "--deadline-seconds", "1.5"])).toBe(1.5)
    expect(headlessDeadlineSeconds(["--headless", "--task=x", "--deadline-seconds=2"])).toBe(2)
    expect(headlessDeadlineSeconds(["--headless", "--task", "x"])).toBeUndefined()
  })

  it("rejects nonpositive and nonfinite deadlines", () => {
    for (const value of ["0", "-1", "Infinity", "NaN"]) {
      expect(() => headlessDeadlineSeconds(["--headless", "--task", "x", `--deadline-seconds=${value}`])).toThrow("positive finite number")
    }
  })

  it("names launch options in the usage text", () => {
    expect(HEADLESS_USAGE).toContain("--headless")
    expect(HEADLESS_USAGE).toContain("--acp")
    expect(HEADLESS_USAGE).toContain("--disable-tool")
    expect(HEADLESS_USAGE).toContain("--auth-profile")
    expect(HEADLESS_USAGE).toContain("--auth-snapshot")
    expect(HEADLESS_USAGE).not.toContain("--description")
    expect(HEADLESS_USAGE).not.toContain("--workflow")
    expect(HEADLESS_USAGE).toContain("--task")
    expect(HEADLESS_USAGE).toContain("--allow-persistent-processes")
    expect(HEADLESS_USAGE).toContain("shared production runner")
    expect(HEADLESS_USAGE).not.toContain("hardcoded efficiency")
    expect(HEADLESS_USAGE).not.toContain("task-profile.ts")
  })
})
