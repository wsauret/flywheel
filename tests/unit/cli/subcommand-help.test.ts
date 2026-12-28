/** Help on every registered command: `flywheel <noun> --help` and `flywheel <noun> <verb> --help` print help
 *  on stdout, print nothing on stderr, leave the exit status 0, and never run the verb's action. The cases come from
 *  the kernel table and the installed module catalog, so a verb is covered as soon as it is registered. A module verb
 *  that does not answer help itself is replaced by a recorder, so a dispatch that reaches it fails the case; a verb
 *  that answers help itself runs, in an isolated account home and project, with a launcher that starts nothing. */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Log } from "../../../src/infra/diagnostics/log.js"
import type { StartupDirectories } from "../../../src/infra/platform/files/directory-authorities.js"
import { createPersistentProcessManager } from "../../../src/infra/supervision/persistent/persistent-process-manager.js"
import type { LauncherContext } from "../../../src/infra/process-supervisor.js"
import { subcommandDispatch, SUBCOMMANDS } from "../../../src/cli/subcommands.js"
import { installedCliNouns, installedModules, type FirstPartyModule } from "../../../src/orchestration/module-contract/module-catalog.js"
import { DEVELOPMENT_MODULES } from "../../../src/orchestration/development-modules.js"
import type { CliNounContribution, CliVerb, CommandProcessResources } from "../../../src/orchestration/module-contract/cli-contribution.js"
import { refusingLauncher } from "../../helpers/launcher-fake.js"
import { canonicalTestDirectory, temporaryDirectories, projectFolders } from "../../helpers/directories.js"

const noLaunch = (): Promise<never> => Promise.reject(new Error("no help answer starts a process"))
const launcher: LauncherContext = { scope: refusingLauncher, guardian: { openGeneration: noLaunch, pid: noLaunch }, startGuardian: noLaunch }
const resources: CommandProcessResources = { persistentProcessManager: createPersistentProcessManager({ launch: noLaunch }), allowPersistentProcesses: false }

const reached: string[] = []

/** The catalog of a source run, which adds the development modules to the shipped ones, with every verb that does not
 *  answer help itself replaced by a recorder. */
const recordingCatalog: readonly FirstPartyModule[] = [...installedModules(), ...DEVELOPMENT_MODULES].map((module): FirstPartyModule => ({
  ...module,
  contributions: module.contributions.map((contribution) => contribution.domain === "cli"
    ? { ...contribution, value: { ...contribution.value, verbs: recordingVerbs(contribution.id, contribution.value.verbs) } }
    : contribution),
}))

function recordingVerbs(noun: string, verbs: CliNounContribution["verbs"]): CliNounContribution["verbs"] {
  return Object.fromEntries(Object.entries(verbs).map(([verb, definition]): [string, CliVerb] => [verb, definition.answersHelp === true
    ? definition
    : { ...definition, run: (args) => { reached.push(`${noun} ${verb} ${args.join(" ")}`) } }]))
}

/** The plain words a verb's syntax starts with: `login --<provider>` gives `login`, and `[install|uninstall]` none. */
function leadingWords(syntax: string, count: number): readonly string[] | undefined {
  const words = syntax.split(" ").slice(0, count)
  return words.length === count && words.every((word) => /^[a-z][a-z-]*$/.test(word)) ? words : undefined
}

/** Check each registered form. Only independent help parsers need both spellings;
 *  the synthetic module tests cover the shared selector's short flag. */
function commandLines(): readonly (readonly string[])[] {
  const lines = new Map<string, readonly string[]>()
  const add = (words: readonly string[], ownHelp = false) => {
    lines.set(words.join(" "), [...words, "--help"])
    if (ownHelp) lines.set(`${words.join(" ")} -h`, [...words, "-h"])
  }
  for (const [noun, { verbs }] of Object.entries(SUBCOMMANDS)) {
    add([noun], true)
    for (const { syntax } of verbs) {
      const verb = leadingWords(syntax, 1)
      if (verb) add([noun, ...verb], noun !== "font" && noun !== "auth")
    }
  }
  for (const [noun, { verbs }] of installedCliNouns(recordingCatalog)) {
    add([noun])
    for (const [verb, { forms, answersHelp }] of Object.entries(verbs)) {
      add([noun, verb], answersHelp)
      for (const form of forms ?? []) {
        const words = leadingWords(form.syntax, 2)
        if (words?.[0] === verb) add([noun, ...words], answersHelp)
      }
    }
  }
  return [...lines.values()]
}

const temporary = temporaryDirectories()

/** A project and an account home of its own, whose config turns off the modules `disabled` names. */
function isolatedDirectories(disabled: readonly string[] = []): StartupDirectories {
  const accountHome = canonicalTestDirectory(temporary("flywheel-help-account-"))
  const userDataRoot = join(accountHome, ".flywheel")
  mkdirSync(userDataRoot, { recursive: true })
  writeFileSync(join(userDataRoot, "flywheel.toml"), `disabled_modules = [${disabled.map((id) => `"${id}"`).join(", ")}]\n`)
  const projectRoot = canonicalTestDirectory(temporary("flywheel-help-project-"))
  return { ...projectFolders(projectRoot), executionCwd: projectRoot, accountHome, userDataRoot }
}

interface Answer {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

const originalLog = console.log
const originalError = console.error
const originalExitCode = process.exitCode

/** The output of the command that runs now. A command module can keep the `console.log` it finds when it loads, so
 *  the console stays replaced for the whole file and writes through when no command runs. */
let output: { stdout: string; stderr: string } | undefined

beforeAll(() => {
  console.log = (...values: unknown[]) => { if (output) output.stdout += `${values.map(String).join(" ")}\n`; else originalLog(...values) }
  console.error = (...values: unknown[]) => { if (output) output.stderr += `${values.map(String).join(" ")}\n`; else originalError(...values) }
})

afterAll(() => {
  console.log = originalLog
  console.error = originalError
})

/** Runs `flywheel <words>` through the subcommand dispatcher and records both output streams and the exit status. */
async function answer(words: readonly string[], directories: StartupDirectories): Promise<Answer> {
  const [name = "", ...args] = words
  const dispatch = await subcommandDispatch(name, recordingCatalog) ?? expect.unreachable(`${name} is a registered noun`)
  const captured = { stdout: "", stderr: "" }
  let exitCode: number | undefined
  using _stdout = spyOn(process.stdout, "write").mockImplementation((chunk) => { captured.stdout += String(chunk); return true })
  using _stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => { captured.stderr += String(chunk); return true })
  using _exit = spyOn(process, "exit").mockImplementation((code) => { exitCode = Number(code ?? 0); throw new Error(`process.exit(${exitCode})`) })
  output = captured
  process.exitCode = 0
  try {
    await dispatch(args, directories, launcher, resources)
  } catch (cause) {
    if (exitCode === undefined) throw cause
  } finally {
    output = undefined
    // Some verbs open the project log even for help. Close it before the temporary project goes away.
    await Log.closeGlobal()
  }
  return { ...captured, exitCode: exitCode ?? Number(process.exitCode ?? 0) }
}

beforeEach(() => { reached.length = 0 })
afterEach(() => { process.exitCode = originalExitCode })

describe("help on every registered command", () => {
  const cases = commandLines().map((words) => ({ command: words.join(" "), words }))

  it.each(cases)("flywheel $command prints help on stdout with exit status 0 and runs nothing", async ({ words }) => {
    const result = await answer(words, isolatedDirectories())

    expect({ stderr: result.stderr, exitCode: result.exitCode, reached }).toEqual({ stderr: "", exitCode: 0, reached: [] })
    expect(result.stdout).toContain("Usage")
    if (words[0] === "sessions" && words.at(-1) === "--help") {
      expect(result.stdout).toContain("flywheel sessions list")
      expect(result.stdout).toContain("--project-root")
      expect(result.stdout).toContain("--json")
      expect(result.stdout).toContain("lastActiveAt")
      expect(result.stdout).toMatch(/flywheel --session-id [a-f0-9]{12}\b/)
    }
  })

  it.each([...installedCliNouns(recordingCatalog)].flatMap(([noun, { module, verbs }]) => Object.keys(verbs).map((verb) => ({ noun, verb, module }))))(
    "flywheel $noun $verb --help answers while the project turns $module off",
    async ({ noun, verb, module }) => {
      const result = await answer([noun, verb, "--help"], isolatedDirectories([module]))

      expect({ stderr: result.stderr, exitCode: result.exitCode, reached }).toEqual({ stderr: "", exitCode: 0, reached: [] })
      expect(result.stdout).toContain("Usage")
    },
  )
})
