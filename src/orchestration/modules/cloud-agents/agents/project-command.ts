import { randomUUID } from "node:crypto"
import { mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative, sep } from "node:path"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { withContainedDirectory } from "../../../../infra/platform/files/descriptor-directory.js"
import { ensurePrivateRootDirectoryAsync } from "../../../../infra/platform/files/private-path.js"
import { LOCAL_ENVIRONMENT } from "../../../agent-runtime/tools/environment/local-environment.js"
import { MAX_CALL_DATA_BYTES, type RuntimeTool, type RuntimeToolInput, type ToolContext } from "../../../agent-runtime/tools/types.js"
import { commandEntry, commandFile } from "../connection/command-file.js"
import type { MachineFiles } from "../connection/machine-files.js"
import { below } from "../connection/machine-paths.js"
import { isEnvironmentFile, isForeign, isUnnameableOnWindows } from "../landing/project-files.js"

type Files = MachineFiles["command"]
type Transfer = (write: boolean, signal: AbortSignal | undefined, act: (files: Files) => Promise<void>) => Promise<void>

/** The model supplies only file names relative to the current directory. Both computers use these names, never
 *  a path returned by the machine. A path cannot be both a file and a parent, including across the two lists. */
function fileNames(input: RuntimeToolInput, workTree: string, directory: string) {
  const prefix = relative(workTree, directory).split(sep).join("/")
  if (!below(workTree, directory)) throw new Error("The working directory is outside the cloud work tree.")
  const names = new Set<string>()
  function files(key: "input_files" | "output_files") {
    const values = input[key]
    if (values === undefined) return []
    if (!Array.isArray(values)) throw new TypeError(`${key} must be a list of relative paths.`)
    return values.map((value: unknown) => {
      if (typeof value !== "string") throw new TypeError(`${key} must contain file names.`)
      const path = value.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "")
      const machine = prefix ? `${prefix}/${path}` : path
      const parts = machine.split("/")
      if (!path.isWellFormed() || isForeign(machine) || isUnnameableOnWindows(machine)
        || parts.some(part => !part || /^(?:\.{1,2}|\.git|git~\d+)$/i.test(part.normalize("NFKD").replace(/\p{Default_Ignorable_Code_Point}/gu, "")))) {
        throw new Error(`Use a relative file path without links, Git or Flywheel state: ${value}`)
      }
      if (key === "output_files" && isEnvironmentFile(path)) throw new Error("An environment file cannot be returned to the machine.")
      const identity = path.normalize("NFC").toLowerCase()
      if (names.has(identity)) throw new Error(`Duplicate command file: ${value}`)
      names.add(identity)
      return { path, machine }
    })
  }
  const inputs = files("input_files")
  const outputs = files("output_files")
  for (const path of names) {
    for (let end = path.indexOf("/"); end >= 0; end = path.indexOf("/", end + 1)) {
      if (names.has(path.slice(0, end))) throw new Error(`A file cannot also be a folder: ${path}`)
    }
  }
  return { inputs, outputs }
}

function commandFolder(cwd: string, { inputs, outputs }: ReturnType<typeof fileNames>, transfer: Transfer, holdOutput?: () => () => void): NonNullable<ToolContext["commandFiles"]> {
  let created = false
  let source: Files | undefined
  let release: (() => void) | undefined
  return {
    async stage(signal) {
      await mkdir(cwd, { mode: 0o700 })
      created = true
      await ensurePrivateRootDirectoryAsync(cwd)
      if (!inputs.length && !outputs.length) return
      await transfer(false, signal, async files => {
        source = files
        let room = MAX_CALL_DATA_BYTES
        for (const { path, machine } of inputs) {
          const bytes = await files.input(machine, room, signal)
          const { parts, name } = commandEntry(path)
          await withContainedDirectory(cwd, parts, { noFollowBase: true }, async parent => {
            await parent.writeStreamExclusive(name, [bytes], { maxBytes: bytes.byteLength, signal })
          })
          room -= bytes.byteLength
        }
        for (const { path, machine } of outputs) {
          await files.checkNew(machine, signal)
          await mkdir(join(cwd, ...commandEntry(path).parts), { recursive: true })
        }
      })
      if (outputs.length) release = holdOutput?.()
    },
    async finish(success, signal) {
      const failures: string[] = []
      if (outputs.length) {
        let sent = 0
        try {
          if (!success) throw new Error("The command did not complete successfully.")
          let room = MAX_CALL_DATA_BYTES
          const checked = outputs.map(({ path, machine }) => {
            const bytes = commandFile(cwd, path, room)
            room -= bytes.byteLength
            return { machine, bytes }
          })
          await transfer(true, signal, async files => {
            if (source !== files) throw new Error("The cloud machine changed while the command ran.")
            for (const { machine, bytes } of checked) {
              await files.create(machine, bytes, signal)
              sent++
            }
          })
        } catch (error) {
          failures.push(`Confirmed ${sent} of ${outputs.length} output files. ${errorMessage(error)} Do not repeat the command. Check its effects first.`)
        }
      }
      if (created) {
        try { await rm(cwd, { recursive: true, force: true }) }
        catch (error) { failures.push(`Could not remove the command folder: ${errorMessage(error)}`) }
      }
      release?.()
      return failures.length ? failures.join("\n") : undefined
    },
  }
}

/** Only the dispatched Bash input selects the computer. No message from the machine participates, including a
 *  tool's repairs. Admission chooses the same private working directory that execution will create after approval. */
export function projectCommands(local: RuntimeTool, remote: RuntimeTool, workTree: string, readOnly: boolean, transfer: Transfer, holdOutput?: () => () => void): RuntimeTool {
  const admitted = new WeakMap<RuntimeToolInput, Pick<ToolContext, "executionCwd" | "commandFiles" | "executionEnvironment">>()
  return {
    ...remote,
    async prepareAdmission(input, context, signal) {
      const tool = input.needs_this_computer === true ? local : remote
      return await tool.prepareAdmission?.(input, context, signal) ?? {}
    },
    async executionPolicy(input, context) {
      if (input.needs_this_computer !== true) return await remote.executionPolicy?.(input, context)
      if (input.mutates === true || input.persist_after_exit === true || input.cwd !== undefined) return "A project computer command runs in a temporary folder. Omit cwd, mutates and persist_after_exit."
      try {
        const files = fileNames(input, workTree, context.executionCwd)
        if (readOnly && files.outputs.length) return "A read-only agent cannot return files to the project."
        const cwd = join(tmpdir(), `flywheel-command-${randomUUID()}`)
        const here = { executionEnvironment: LOCAL_ENVIRONMENT, executionCwd: cwd, commandFiles: commandFolder(cwd, files, transfer, holdOutput) }
        const refusal = await local.executionPolicy?.(input, { ...context, ...here })
        if (refusal === undefined) admitted.set(input, here)
        return refusal
      } catch (error) { return errorMessage(error) }
    },
    async execute(input, context) {
      if (input.needs_this_computer !== true) return await remote.execute(input, context)
      const here = admitted.get(input)
      if (!here) return { content: "The project computer did not admit this command.", outcome: "error" }
      admitted.delete(input)
      return await local.execute(input, { ...context, ...here })
    },
  }
}
