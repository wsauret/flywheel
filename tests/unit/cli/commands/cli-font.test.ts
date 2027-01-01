import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test"
import { runFont } from "../../../../src/cli/commands/font.js"
import type { AccountDirectories } from "../../../../src/infra/platform/files/directory-authorities.js"
import { refusingLauncher } from "../../../helpers/launcher-fake.js"

/** An unknown command must answer before it reads a directory or launches. */
const directories: AccountDirectories = { userDataRoot: "/nowhere/.flywheel", accountHome: "/nowhere" }

describe("font cli", () => {
  let lines: string[] = []
  let errorLines: string[] = []
  const originalLog = console.log
  const originalError = console.error
  const originalExit = process.exit

  beforeEach(() => {
    lines = []
    errorLines = []
    console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "))
    console.error = (...args: unknown[]) => errorLines.push(args.map(String).join(" "))
    process.exit = mock(() => { throw new Error("process.exit") })
  })

  afterEach(() => {
    console.log = originalLog
    console.error = originalError
    process.exit = originalExit
  })

  it("prints only the reason and the help command for an unknown command, on stderr", async () => {
    await expect(runFont(["wat"], directories, refusingLauncher)).rejects.toThrow("process.exit")
    expect(errorLines).toEqual(["Unknown font command: wat\nRun 'flywheel font --help' for usage."])
    expect(lines).toEqual([])
  })
})
