import { describe, expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import { callerToolGrant } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-exposure-planner.js"
import { prepareToolCall, executePreparedTool } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-dispatch.js"
import { capabilityAccessFor } from "../../../../../src/orchestration/agent-runtime/tools/types.js"
import { startModulePolicy } from "../../../../../src/orchestration/config/policy/module-policy.js"
import { moduleProtocolRows } from "../../../../../src/orchestration/module-contract/module-catalog.js"
import { composeRealmModuleSnapshot } from "../../../../../src/orchestration/module-contract/module-composition.js"
import { decodeModuleState } from "../../../../../src/orchestration/config/module-descriptor.js"
import * as assets from "../../../../../src/infra/platform/native-assets.js"
import { computerUseModule } from "../../../../../src/orchestration/modules/computer-use/module.js"
import { MODULE_PRESETS } from "../../../../../src/protocol/runtime/module-ids.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { fakeOwnedCommandRunner } from "../../../../helpers/owned-command-fake.js"
import { requestAdmission } from "../../../../helpers/request-tool-surface.js"
import { capabilityAccessHolding, makeContext } from "../../agent-runtime/tools/_fixtures.js"
import { plan } from "../../agent-runtime/tools/dispatch/_planner-fixtures.js"

describe("Computer use", () => {
  const temporaryDirectory = temporaryDirectories()

  test("ships in Tools with the privacy disclosure and follows the account selection", () => {
    const row = (source: string) => moduleProtocolRows(decodeModuleState(source).moduleIds).find(({ id }) => id === "computer-use")
    const installed = row("")
    expect(installed).toMatchObject({
      installed: true,
      effective: true,
      setting: { label: "Computer use", topic: "Tools & permissions", control: "binary" },
    })
    const description = installed?.setting?.description
    for (const disclosure of ["across projects", "unmasked screenshots", "model providers", "session history"]) expect(description).toContain(disclosure)
    expect(row('disabled_modules = ["computer-use"]')?.effective).toBe(false)
    expect(MODULE_PRESETS.full.moduleIds).toContain("computer-use")
    expect(MODULE_PRESETS.minimal.moduleIds).not.toContain("computer-use")
  })

  test("shares the short form but refuses even an explicit grant for a read-only agent", async () => {
    const capabilities = capabilityAccessHolding(["computer-use"])
    const { run, calls } = fakeOwnedCommandRunner()
    const runtime = computerUseModule.runtime.create({ runOwnedCommand: run, capabilityAccess: capabilities })
    const runtimes = [["computer-use", runtime]] as const
    const chat = await plan({ capabilities, purpose: { kind: "unattended-chat" }, unattendedTree: true }, runtimes)
    const tool = chat.tools.get("computer")
    expect(chat.usable.has("computer")).toBe(true)
    expect(tool?.inputSchema).toMatchObject({ type: "object", properties: { action: { type: "string" }, x: { type: "number" }, foreground: { type: "boolean" } }, additionalProperties: true })
    const chatAdmission = await requestAdmission(chat.tools)
    const contract = await executePreparedTool(prepareToolCall({ name: "computer", id: "help", input: {} }, chat.tools, chatAdmission), makeContext())
    expect(contract.content).toContain("Contract of the computer tool.")
    expect(contract.content).toContain("fill replaces the whole value")
    expect(contract.content).not.toContain("divided by returned image size")
    for (const input of [
      { action: "raw" }, { action: "click" }, { action: "screenshot", app: "Editor" },
      { action: "find", windowId: "w-42" }, { action: "focusWindow", windowId: "w-42" },
    ]) {
      const malformed = prepareToolCall({ name: "computer", id: "invalid", input }, chat.tools, chatAdmission)
      const correction = await executePreparedTool(malformed, makeContext())
      expect(correction.outcome).toBe("error")
      expect(String(correction.content)).toEndWith(String(contract.content))
    }

    const granted = callerToolGrant(["read", "computer"])
    const readOnly = await plan({ capabilities, treeHosted: true, readOnly: true }, runtimes, { granted })
    expect(readOnly.usable.has("computer")).toBe(false)
    expect(readOnly.tools.get("computer")?.description).toBe(tool?.description)
    const admission = await requestAdmission(readOnly.tools)
    for (const input of [{}, { action: "status" }]) {
      const call = prepareToolCall({ name: "computer", id: "c", input }, readOnly.tools, admission)
      const result = await executePreparedTool(call, makeContext())
      expect(result.outcome).toBe("error")
      expect(result.content).toContain("read-only")
    }
    expect(capabilities.admissions).toEqual([])
    expect(calls).toHaveLength(0)
  })

  test("refuses an action beside another call of its message and lets a reading run there", async () => {
    using _path = spyOn(assets, "agentDesktopPath").mockReturnValue("/scratch/automation/program")
    const { run, calls } = fakeOwnedCommandRunner()
    const tool = computerUseModule.runtime.create({ runOwnedCommand: run, capabilityAccess: capabilityAccessHolding(["computer-use"]) })
    if (!tool) throw new Error("missing computer tool")
    const shared = makeContext({ messageCallCount: () => 2 })
    expect(await tool.execute({ action: "press", windowId: "w-42", key: "return" }, shared)).toEqual({
      outcome: "error",
      content: "Nothing was sent. An action must be the only call of its message, so that you see its effect before you choose the next one. Call it again alone.",
    })
    expect(calls).toHaveLength(0)
    await tool.execute({ action: "windows" }, shared)
    expect(calls).toHaveLength(1)
    await tool.execute({ action: "press", windowId: "w-42", key: "return" }, makeContext({ messageCallCount: () => 1 }))
    expect(calls.some(({ command }) => command[1] === "press")).toBe(true)
  })

  test("refuses a new desktop action on a request planned before a disable", async () => {
    const configPath = join(temporaryDirectory("computer-policy-"), "flywheel.toml")
    const { policy, dispose } = await startModulePolicy({ configPath })
    try {
      const capabilities = capabilityAccessFor(policy)
      const { run, calls } = fakeOwnedCommandRunner()
      const runtime = computerUseModule.runtime.create({ runOwnedCommand: run, capabilityAccess: capabilities })
      const { tools } = await plan({ capabilities }, [["computer-use", runtime]])
      const call = prepareToolCall({ name: "computer", id: "c", input: { action: "status" } }, tools, await requestAdmission(tools))
      expect(await policy.select(policy.state().moduleIds.filter((id) => id !== "computer-use"))).toEqual({ ok: true })
      const result = await executePreparedTool(call, makeContext({ capabilityAccess: capabilities }))
      expect(result.outcome).toBe("error")
      expect(result.content).toContain("computer-use is turned off")
      expect(result.content).not.toContain("Contract of the computer tool.")

      const live = composeRealmModuleSnapshot(policy.state())
      const next = await plan({ capabilities, treeHosted: true }, [["computer-use", runtime]], { live })
      expect(next.usable.has("computer")).toBe(false)
      const refused = await next.tools.get("computer")?.execute({ action: "status" }, makeContext())
      expect(refused?.content).toContain("computer-use is turned off")
      expect(calls).toHaveLength(0)
    } finally {
      await dispose()
    }
  })
})
