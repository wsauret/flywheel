import { serveMethods } from "../../src/infra/process/workers/worker-methods.js"

/** How the hosted object of a test behaves. */
export interface TestObjectInit {
  /** The opens that throw before one succeeds. */
  readonly refusedOpens?: number
  readonly closeFails?: boolean
}

let opens = 0

/** The object that the tests of `worker-methods.ts` host, on either thread. */
export function openTestObject({ refusedOpens = 0, closeFails = false }: TestObjectInit) {
  opens += 1
  if (opens <= refusedOpens) throw new Error(`refused open ${opens}`)
  const values: string[] = []
  return {
    /** Every value added so far, which shows the order of the calls. */
    add(value: string) {
      values.push(value)
      return [...values]
    },
    opens: () => opens,
    refuse(): void { throw new Error("refused call") },
    /** Ends this thread as a finished one ends. */
    exit(): void { process.exit(0) },
    /** Ends this thread through an error that no call reports. */
    crash(): void { queueMicrotask(() => { throw new Error("crashed") }) },
    close(): void { if (closeFails) throw new Error("refused close") },
  }
}

export type TestObject = ReturnType<typeof openTestObject>

if (!Bun.isMainThread) serveMethods(openTestObject)
