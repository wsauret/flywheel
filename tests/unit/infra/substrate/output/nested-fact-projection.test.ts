import { describe, expect, it } from "bun:test"
import type { StoredFact } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { nestedFactProjectionEvents } from "../../../../../src/infra/substrate/output/nested-fact-projection.js"
import { OutputProjector } from "../../../../../src/infra/substrate/output/projector/output-projector.js"

function stored(type: string, actor: string, payload: StoredFact["payload"], timestamp = 42): StoredFact {
  return {
    aggregateId: "session:s1",
    type,
    version: type === "tool.input.completed" ? 2 : type === "tool.result.recorded" || type === "tool.execution_output.recorded" ? 3 : 1,
    timestamp,
    actor,
    sessionId: "s1",
    payload: type === "tool.input.completed" ? { providerCallId: payload.toolUseId, providerToolName: payload.toolName, modelRequestId: "request-1", ...payload } : payload,
    position: 1,
    id: "event-1",
    seq: 1,
  }
}

describe("nestedFactProjectionEvents", () => {
  it("maps nested input, output and result facts into a completed execute child", () => {
    const input = nestedFactProjectionEvents(stored("tool.input.completed", "agent", {
      toolUseId: "nested-1",
      toolName: "list",
      input: { path: "." },
      inputBytes: 12,
      inputSha256: "hash",
      inputPreview: "preview",
      executionMode: "foreground",
      traceKind: "tool",
      childHasOwnViewport: false,
      parentToolUseId: "code-1",
    }, 2))
    expect(input).toEqual([{
      type: "tool-input-complete",
      toolUseId: "nested-1",
      name: "list",
      input: { path: "." },
      timestamp: 2,
      parentToolUseId: "code-1",
      nestedInCode: true,
    }])

    const result = nestedFactProjectionEvents(stored("tool.result.recorded", "flywheel", {
      toolUseId: "nested-1",
      outcome: "ok",
      content: "three entries",
      contentPreview: "preview",
      details: { count: 3 },
      parentToolUseId: "code-1",
    }, 4))
    expect(result).toEqual([{
      type: "tool-result",
      toolUseId: "nested-1",
      outcome: "ok",
      content: [{ type: "text", text: "three entries" }],
      source: "render",
      timestamp: 4,
      parentToolUseId: "code-1",
      details: { count: 3 },
    }])

    const output = nestedFactProjectionEvents(stored("tool.execution_output.recorded", "flywheel", {
      toolUseId: "nested-1",
      output: "progress",
      parentToolUseId: "code-1",
    }, 3))
    expect(output).toEqual([{
      type: "tool-execution-output-recorded",
      toolUseId: "nested-1",
      output: "progress",
      parentToolUseId: "code-1",
    }])

    const projector = new OutputProjector({ executionCwd: "/workspace" })
    projector.apply({ type: "tool-input-complete", toolUseId: "code-1", name: "code", input: { source: "return tools.list({ path: '.' })" }, timestamp: 1 })
    for (const event of [...input, ...output, ...result]) projector.apply(event)

    expect(projector.getBlocks()).toMatchObject([
      { kind: "tool", name: "code" },
      { kind: "tool", name: "list", runCategoryOverride: "execute", content: "three entries", status: "completed" },
    ])
    expect(projector.getBlocks()[1]).not.toHaveProperty("invocationBody")
  })

  // PI-INTERACTION-223: the script's result names the call that made each image, so a dropped image, a cut result, or
  // a file that holds the text of an image line changes no other row.
  it("states on each row of a script the images that its own call produced", () => {
    const run = (imageCalls: string[] | undefined) => {
      const projector = new OutputProjector({ executionCwd: "/workspace" })
      projector.apply({ type: "tool-input-complete", toolUseId: "code-1", name: "code", input: { source: "nested calls" }, timestamp: 1 })
      const nested = (sequence: number, content: string) => [
        stored("tool.input.completed", "agent", {
          toolUseId: `code-1#${sequence}`, toolName: "capture", input: { page: String(sequence) }, inputBytes: 12, inputSha256: "hash", inputPreview: "preview",
          executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false, parentToolUseId: "code-1",
        }),
        stored("tool.result.recorded", "flywheel", { toolUseId: `code-1#${sequence}`, outcome: "ok", content, parentToolUseId: "code-1" }),
      ]
      // The third call's file holds the text of an image line, and the second call's image is not on the result.
      for (const fact of [...nested(2, "two\n[image image/jpeg]"), ...nested(3, "[image image/png]\nnotes"), ...nested(1, "page\n[image image/png]\n[image image/png]")]) {
        for (const event of nestedFactProjectionEvents(fact)) projector.apply(event)
      }
      projector.apply({
        type: "tool-result", toolUseId: "code-1", outcome: "ok", timestamp: 9, ...(imageCalls ? { details: { imageCalls } } : {}),
        content: [{ type: "text", text: "done" }, { type: "image", mediaType: "image/png", data: "first-bytes", source: "a.png" }, { type: "image", mediaType: "image/png", data: "second-bytes" }],
      })
      expect(JSON.stringify(projector.getBlocks())).not.toContain("-bytes")
      return projector.getBlocks().flatMap((block) => block.kind === "tool" && block.name === "capture" ? [[block.id, block.imageCount, block.imageText, block.content]] : [])
    }
    expect(run(["code-1#1", "code-1#1"])).toEqual([
      ["code-1#2", undefined, undefined, "two\n[image image/jpeg]"],
      ["code-1#3", undefined, undefined, "[image image/png]\nnotes"],
      ["code-1#1", 2, "[image: a.png]\n[image: image/png]", "page"],
    ])
    // A result that names no producer, as every earlier build stored it, leaves the rows without a picture.
    expect(run(undefined).map(([, count]) => count)).toEqual([undefined, undefined, undefined])
  })

  it("shows a call that was refused at validation as an error row with its input and reason", () => {
    const events = nestedFactProjectionEvents(stored("tool.validation.failed", "flywheel", {
      toolUseId: "code-1#1", toolName: "list", input: { path: 7 }, inputBytes: 10, inputSha256: "hash", inputPreview: "preview",
      executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false, reason: "Expected string for `path`", parentToolUseId: "code-1",
    }, 5))
    const projector = new OutputProjector({ executionCwd: "/workspace" })
    projector.apply({ type: "tool-input-complete", toolUseId: "code-1", name: "code", input: { source: "nested" }, timestamp: 1 })
    for (const event of events) projector.apply(event)
    expect(projector.getBlocks()).toMatchObject([
      { kind: "tool", name: "code" },
      { kind: "tool", id: "code-1#1", name: "list", runCategoryOverride: "execute", status: "error", content: "Expected string for `path`" },
    ])
  })

  it("ignores supported top-level facts and unrelated facts", () => {
    expect(nestedFactProjectionEvents(stored("tool.result.recorded", "flywheel", {
      toolUseId: "top-1",
      outcome: "ok",
      contentPreview: "done",
    }))).toEqual([])
    expect(nestedFactProjectionEvents(stored("model.turn.completed", "provider", {
      isError: false,
    }))).toEqual([])
  })

  it("refines one visible child by id without a live body and omits hidden children", () => {
    const projector = new OutputProjector({ executionCwd: "/workspace" })
    projector.apply({ type: "tool-input-complete", toolUseId: "code-1", name: "code", input: { source: "nested calls" }, timestamp: 1 })
    const facts = [
      stored("tool.input.completed", "agent", {
        toolUseId: "memory-1", toolName: "memory", input: { action: "add", content: "Prefers Bun." }, inputBytes: 40, inputSha256: "memory-hash", inputPreview: "preview", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false, parentToolUseId: "code-1",
      }, 2),
      stored("tool.result.recorded", "flywheel", {
        toolUseId: "memory-1", outcome: "error", content: "Memory write failed", parentToolUseId: "code-1",
      }, 3),
      stored("tool.input.completed", "agent", {
        toolUseId: "process-1", toolName: "process", input: { action: "list" }, inputBytes: 17, inputSha256: "process-hash", inputPreview: "preview", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false, parentToolUseId: "code-1",
      }, 4),
    ]
    for (const fact of facts) for (const event of nestedFactProjectionEvents(fact)) projector.apply(event)

    const children = projector.getBlocks().filter((block) => block.kind === "tool" && block.runCategoryOverride === "execute")
    expect(children).toHaveLength(1)
    expect(children[0]).toMatchObject({ id: "memory-1", name: "memory", status: "error", errorMessage: "Memory write failed" })
    expect(children[0]).not.toHaveProperty("invocationBody")
  })
})
