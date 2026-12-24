import { resolve } from "node:path"
import { getSystemErrorMap } from "node:util"
import { canonicalMutationPath } from "../../../../infra/process/locks/file-mutation-queue.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { errnoCode } from "../../../../infra/platform/files/system-error.js"
import type { DispatchedToolContext, RuntimeTool, RuntimeToolInput, ToolResult } from "../types.js"
import { sessionPathInput } from "./tool-paths.js"

// What the forms of the file tools that only scripts call share. A program cannot notice a repaired path, so these
// calls take a path as it is written, except the session paths and the home directory that the native tools also know.

interface ScriptFileTool extends Omit<RuntimeTool, "prepareAdmission" | "execute"> {
  /** What the path of a call must be. */
  readonly target: Parameters<typeof sessionPathInput>[2]
  /** Runs a call on `target`, the one path that its admission also named. A call without a path means the execution
   *  directory. */
  readonly execute: (input: RuntimeToolInput, context: DispatchedToolContext, target: string) => Promise<ToolResult>
}

/** A tool as a script reaches it: its admission names the physical target of its `path` for the gates that judge a path,
 *  and a file system error becomes its result (`fileFailure`). */
export function scriptFileTool({ target, execute, ...tool }: ScriptFileTool): RuntimeTool {
  return {
    ...tool,
    prepareAdmission: async (input, context) => {
      const prepared = sessionPathInput(input, context, target, undefined, resolve)
      const { path } = prepared.repair?.input ?? input
      return typeof path === "string" ? { ...prepared, reservedPaths: [canonicalMutationPath(resolve(context.executionCwd, path))] } : prepared
    },
    execute: async (input, context) => {
      const path = resolve(context.executionCwd, typeof input.path === "string" ? input.path : ".")
      try {
        return await execute(input, context, path)
      } catch (error) {
        const failure = fileFailure(error, path)
        if (failure === undefined) throw error
        return { ...failure, outcome: "error" }
      }
    },
  }
}

/** What a script gets for a file system error, or undefined for another error. It rejects with the text and the fields
 *  of Node, so that `error.code === "ENOENT"` works there. An error of Flywheel's own file layer has only the code. */
export function fileFailure(error: unknown, path: string, syscall = "open"): Pick<ToolResult, "errorFields"> & { readonly content: string } | undefined {
  const code = errnoCode(error)
  if (code === undefined) return undefined
  if (error instanceof Error && "syscall" in error) {
    const fields = Object.entries(error).filter(([name, value]) => ["code", "errno", "syscall", "path"].includes(name) && (typeof value === "string" || typeof value === "number"))
    return { content: errorMessage(error), errorFields: Object.fromEntries(fields) }
  }
  const [, text = errorMessage(error)] = [...getSystemErrorMap().values()].find(([name]) => name === code) ?? []
  return { content: `${code}: ${text}, ${syscall} '${path}'`, errorFields: { code, syscall, path } }
}
