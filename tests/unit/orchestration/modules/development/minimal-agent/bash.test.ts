import { describe, expect, test } from "bun:test"
import { appendFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { bashTimeout, createBashRunner, truncateMiddle, type CommandLauncher } from "../../../../../../src/orchestration/modules/development/minimal-agent/bash.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"

const tempDir = temporaryDirectories()

interface Launch {
  readonly command: readonly string[]
  readonly options: unknown
  readonly terminations: unknown[]
}

/** A launcher whose command writes `output` to the file that the harness redirects both streams to and reports
 *  `code` on standard output, then stays, as a call that left a job running does. With `code` undefined it runs
 *  until it is terminated, as a command that outlives its timeout does. */
function fakeLauncher(output: string, code: number | undefined) {
  const launches: Launch[] = []
  const launcher: CommandLauncher = {
    spawnOwned: async (command, options) => {
      const launch: Launch = { command, options, terminations: [] }
      launches.push(launch)
      appendFileSync(command.at(-1) ?? "", output)
      let settle: (exit: { code: number | null; signal: NodeJS.Signals | null }) => void = () => {}
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => { settle = resolve })
      let close = () => {}
      const stdout = new ReadableStream<Uint8Array>({
        start(controller) {
          if (code !== undefined) controller.enqueue(new TextEncoder().encode(`${code}\n`))
          close = () => controller.close()
        },
      })
      return {
        stdout,
        exited,
        terminate: async (cause) => {
          launch.terminations.push(cause)
          close()
          settle({ code: null, signal: "SIGKILL" })
          return exited
        },
      }
    },
  }
  return { launcher, launches }
}

function runner(output: string, code: number | undefined) {
  const fake = fakeLauncher(output, code)
  const workdir = tempDir("minimal-agent-work-")
  const outputDirectory = join(tempDir("minimal-agent-session-"), "log", "outputs")
  return { ...fake, workdir, outputDirectory, run: createBashRunner({ launcher: fake.launcher, shell: "/bin/bash", workdir, outputDirectory, msPerSecond: 1 }) }
}

describe("minimal agent bash", () => {
  test("a command runs in the work directory with both streams in its saved output file, and its call returns while a job it left runs", async () => {
    const { run, launches, workdir, outputDirectory } = runner("out\nerr\n", 3)
    expect(await run({ command: "make test", description: "Run the tests" }, 7, 2)).toMatch(/^out\nerr\n\[exit 3, \d+\.\ds\]$/)
    const path = join(outputDirectory, "t007_c2.txt")
    expect(launches[0]?.command).toEqual(["/bin/bash", "-c", expect.any(String), "/bin/bash", "make test", path])
    expect(launches[0]?.options).toEqual({ cwd: workdir, stdin: "ignore" })
    expect(readFileSync(path, "utf8")).toBe("$ make test\nout\nerr\n")
  })

  test("a command without output reports its status alone", async () => {
    expect(await runner("", 0).run({ command: "true" }, 1, 1)).toMatch(/^\[exit 0, \d+\.\ds\]$/)
  })

  test("a command that outlives its timeout ends with its whole container and reports the kill", async () => {
    const { run, launches } = runner("partial\n", undefined)
    expect(await run({ command: "sleep 100", timeout_s: 2 }, 1, 1)).toBe("partial\n[killed after 2s timeout]")
    expect(launches[0]?.terminations).toEqual([{ reason: "minimal agent bash timeout", evidence: { timeoutS: 2 } }])
  })

  test("output past 40,000 characters is cut in the middle and names the saved full output", async () => {
    const { run, outputDirectory } = runner(`${"a".repeat(30_000)}${"b".repeat(30_000)}`, 0)
    const shown = await run({ command: "big" }, 1, 1)
    const path = join(outputDirectory, "t001_c1.txt")
    expect(shown).toStartWith(`${"a".repeat(20_000)}\n…[20000 chars truncated; full output: ${path}]…\n${"b".repeat(20_000)}\n[exit 0, `)
    expect(readFileSync(path, "utf8").length).toBe("$ big\n".length + 60_000)
    expect(truncateMiddle("abcdef", 4, undefined)).toBe("ab\n…[2 chars truncated]…\nef")
  })

  test("timeout_s defaults to 120 and accepts whole seconds from 1 to 86,400", () => {
    expect(bashTimeout(undefined)).toEqual({ seconds: 120 })
    expect(bashTimeout(null)).toEqual({ seconds: 120 })
    expect(bashTimeout(1)).toEqual({ seconds: 1 })
    expect(bashTimeout(86_400)).toEqual({ seconds: 86_400 })
    expect(bashTimeout("30")).toEqual({ seconds: 30 })
    expect(bashTimeout(2.9)).toEqual({ seconds: 2 })
    expect(bashTimeout(0)).toEqual({ refusal: "bash: timeout_s must be between 1 and 86400 seconds, got 0; the command was not run" })
    expect(bashTimeout(86_401)).toEqual({ refusal: "bash: timeout_s must be between 1 and 86400 seconds, got 86401; the command was not run" })
    expect(bashTimeout([5])).toEqual({ refusal: "bash: timeout_s must be a number of seconds, got [5]; the command was not run" })
  })

  test("calls whose arguments cannot run are refused before anything starts", async () => {
    const { run, launches } = runner("", 0)
    expect(await run({ description: "No command" }, 1, 1)).toBe("bash: missing or invalid argument(s) command; nothing was run. Received: {\"description\":\"No command\"}")
    expect(await run({ command: "ls", timeout_s: "soon" }, 1, 1)).toBe("bash: timeout_s must be a number of seconds; nothing was run")
    expect(await run({ command: "ls", timeout_s: 0 }, 1, 1)).toBe("bash: timeout_s must be between 1 and 86400 seconds, got 0; the command was not run")
    expect(launches).toEqual([])
  })
})
