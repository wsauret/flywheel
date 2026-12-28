import { realpathSync } from "node:fs"
import { join } from "node:path"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import type { ToolStateSnapshot } from "../../../../../src/infra/substrate/session-content-schema.js"
import { createNestedToolDispatchBatch, createNestedToolFactPublisher, type NestedToolFactPublisher } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/nested-tool-dispatch.js"
import { createToolConcurrencyGate } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-concurrency-gate.js"
import type { ToolExecutionGate } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-dispatch.js"
import type { ToolExposureInput } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-exposure-planner.js"
import { FileReadLedger } from "../../../../../src/orchestration/agent-runtime/tools/files/file-read-ledger.js"
import type { ToolResult, ToolStateBatch } from "../../../../../src/orchestration/agent-runtime/tools/types.js"
import type { CodeModeService, CodeModeServiceOptions } from "../../../../../src/orchestration/modules/code-mode/service.js"
import { createSessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { codeModeRuntimeOver } from "../../../../helpers/code-mode-worker.js"
import type { KernelToolDeps } from "../../../../../src/orchestration/agent-runtime/tools/kernel-tool-deps.js"
import { dispatchedToolContext } from "../../../../helpers/dispatched-tool-context.js"
import { plan } from "../../agent-runtime/tools/dispatch/_planner-fixtures.js"
import { projectFolders } from "../../../../helpers/directories.js"

interface FileScriptOptions {
  /** The planner inputs beside the kernel, such as the agent's grant. */
  readonly planned?: Omit<ToolExposureInput, "kernel" | "modules">
  /** The kernel facts of the agent beside the defaults, in a tree by default. */
  readonly kernel?: Partial<KernelToolDeps>
  readonly service?: CodeModeServiceOptions
  readonly gate?: ToolExecutionGate
  /** Replaces the publisher of the nested calls' records, such as with a slower one. */
  readonly publisher?: (own: NestedToolFactPublisher) => NestedToolFactPublisher
}

/** Scripts of one agent in one temporary project: the real planner, guest, nested dispatcher, file tools, and fact
 *  writer over a real store. `directory` and `codeModeService` come from the calling file, which owns their cleanup. */
export function fileScripts(directory: (prefix: string) => string, codeModeService: (options?: CodeModeServiceOptions) => CodeModeService) {
  return async ({ planned = {}, kernel, service, gate, publisher = (own) => own }: FileScriptOptions = {}) => {
    const project = realpathSync(directory("file-scripts-"))
    const store = createSqliteEventStore(join(directory("file-scripts-store-"), "events.sqlite"))
    const reader = asAsyncEventReadSurface(store)
    const writer = createSessionFactWriter({ sessionId: "session", writer: asAsyncEventWriter(store) })
    const exposure = await plan({ treeHosted: true, ...kernel }, [["code-mode", codeModeRuntimeOver(codeModeService(service))]], planned)
    const code = exposure.tools.get("code")
    if (!code) throw new Error("the plan offers the code tool")
    const readLedger = new FileReadLedger()
    let saved: ToolStateSnapshot = []
    let scripts = 0
    const outputs: string[] = []
    const state: ToolStateBatch = {
      values: () => saved,
      reserve: (changes) => {
        const next = new Map(saved)
        for (const [key, value] of changes) if (value === undefined) next.delete(key); else next.set(key, value)
        saved = [...next]
        return { owner: "code", changes }
      },
    }
    return {
      project, exposure, code,
      /** Every live output that the scripts gave their row so far. */
      outputs,
      path: (...parts: string[]) => join(project, ...parts),
      /** What the scripts saved so far. */
      saved: () => saved,
      /** Runs one script as the agent's next `code` call. Later scripts see the variables that it saved. */
      async run(input: string, signal?: AbortSignal): Promise<ToolResult> {
        const context = dispatchedToolContext({
          ...(signal ? { signal } : {}),
          executionCwd: project, ...projectFolders(project), userDataRoot: "/scratch/test-account", artifactScopeId: "session", retrievalSessionId: "session",
          sessionId: "session", sessionEventWriter: writer, projectionReader: reader, sessionEventStore: reader, readLedger,
          onExecutionOutput: (output) => { outputs.push(output) },
          toolUseId: `outer${++scripts}`, modelRequestId: `request-${scripts}`, openToolState: async () => state,
        })
        const result = await code.execute({ input }, {
          ...context,
          createNestedToolDispatchBatch: (batch) => createNestedToolDispatchBatch({
            ...batch, context, gate: createToolConcurrencyGate(4), executionAdmission: () => ({ ok: true }), publisher: publisher(createNestedToolFactPublisher(context)),
            ...(gate ? { toolExecutionGate: gate } : {}),
          }),
        })
        result.reserveToolState?.()
        return result
      },
      /** Every stored fact of these types, or of all types. */
      facts: (...types: string[]) => store.read({ aggregateId: "session:session", ...(types.length ? { types } : {}) }),
      close(): void {
        writer.dispose()
        store.close()
      },
    }
  }
}
