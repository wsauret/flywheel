import { describe, expect, test } from "bun:test"
import { createHooks } from "../../../../../../src/orchestration/modules/cloud-agents/tool-host/hooks.js"

interface MachineState { open: boolean; machine?: string; readonly calls: string[]; readonly lines: string[] }

/** The hooks of a machine, with the state that the server gives them. */
function hooksOf(overrides: Partial<Parameters<typeof createHooks>[0]> = {}) {
  const state: MachineState = { open: false, calls: [], lines: [] }
  const answer = createHooks({
    startedWithIdentity: false,
    ready: async () => { state.calls.push("ready") },
    validate: async () => { state.calls.push("validate") },
    identify: async (machine) => {
      state.machine ??= machine
      return state.machine === machine
    },
    isOpen: () => state.open,
    report: (line) => { state.lines.push(line) },
    ...overrides,
  })
  const call = async (path: string, init: RequestInit = { method: "POST" }): Promise<number | undefined> =>
    (await answer(new Request(`http://machine.test${path}`, init)))?.status
  const hook = (name: string, body?: string) => call(`/aws/lambda-microvms/runtime/v1/${name}`, { method: "POST", ...(body === undefined ? {} : { body }) })
  return { state, call, hook }
}

const settle = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0) })
const machine = (microvmId: string): string => JSON.stringify({ microvmId, runHookPayload: "" })

describe("the hooks of the provider", () => {
  test("ready answers 503 until its work ended, and does the work once", async () => {
    const work = Promise.withResolvers<void>()
    let runs = 0
    const { hook } = hooksOf({ ready: () => {
      runs += 1
      return work.promise
    } })
    expect([await hook("ready"), await hook("ready")]).toEqual([503, 503])
    work.resolve()
    await settle()
    expect([await hook("ready"), runs]).toEqual([200, 1])
  })

  test("a failure of validate fails the build, and its reason is in the build log", async () => {
    const { hook, state } = hooksOf({ validate: async () => { throw new Error("missing-tool: not found") } })
    await hook("validate")
    await settle()
    expect(await hook("validate")).toBe(500)
    expect(state.lines.join("\n")).toContain("missing-tool: not found")
  })

  test("run gives the machine its one identity, and a body without one is refused", async () => {
    const { hook, state } = hooksOf()
    expect([await hook("run", "{}"), await hook("run", "no JSON")]).toEqual([400, 400])
    expect(state.machine).toBeUndefined()
    expect([await hook("run", machine("vm-1")), await hook("run", machine("vm-1")), await hook("run", machine("vm-2"))]).toEqual([200, 200, 409])
    expect(state.machine).toBe("vm-1")
  })

  test.each([
    ["after the first connection", { open: true, startedWithIdentity: false }],
    ["on a replacement before reconnection", { open: false, startedWithIdentity: true }],
  ])("no hook does anything %s", async (_when, { open, startedWithIdentity }) => {
    const { hook, state } = hooksOf({ startedWithIdentity })
    state.open = open
    expect([await hook("ready"), await hook("validate"), await hook("run", machine("vm-9"))]).toEqual([409, 409, 409])
    await settle()
    expect([state.calls, state.machine]).toEqual([[], undefined])
  })

  test("another method or name is refused, and any other request is not a hook", async () => {
    const { call, hook } = hooksOf()
    expect([await call("/aws/lambda-microvms/runtime/v1/ready", {}), await hook("terminate"), await call("/")]).toEqual([405, 404, undefined])
  })
})