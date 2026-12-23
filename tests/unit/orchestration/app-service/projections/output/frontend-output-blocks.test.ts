import { describe, expect, it } from "bun:test"
import type { AgentGroupBlock, AnyBlock, ToolEntry } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import { compactGroupChild, projectFrontendOutputBlock } from "../../../../../../src/orchestration/app-service/projections/output/frontend-output-blocks.js"
import { hydrateDerivedOutputBlockBody } from "../../../../../../src/orchestration/app-service/projections/output/transcript-queries.js"
import { indexOutputBlocks } from "../../../../../../src/orchestration/session/conversation/transcript/branch-history-builder.js"
import { rowPresentation } from "../../../../../../src/protocol/client/chat/transcript/file-change-body.js"
import { personShellRow } from "../../../../../../src/infra/substrate/output/projector/structured-output-state.js"
import type { MutationEvidence } from "../../../../../../src/infra/substrate/file-mutations/mutation-evidence.js"
import { buildMutationDiffEvidence } from "../../../../../../src/infra/substrate/file-mutations/mutation-diff-evidence.js"

function child(id: string): ToolEntry {
  return { kind: "tool", id, name: "read", action: "file_read", presentation: { name: "Read", detail: `${id}.ts` }, status: "completed", timestamp: 1 }
}

function agentGroup(children: ToolEntry[], totalToolCount: number, containerKind: "subagent" | "workflow" = "subagent"): AgentGroupBlock {
  return {
    kind: "agentGroup",
    containerKind,
    id: "agent-1",
    toolUseId: "tu-agent-1",
    label: "Explorer",
    description: "Searching",
    agentType: "explorer",
    status: "active",
    children,
    totalToolCount,
    timestamp: 1,
  }
}

describe("projectFrontendOutputBlock", () => {
  it.each(["added", "omitted"] as const)("keeps bounded %s evidence on compact children without generating per-file change arrays", (change) => {
    const evidence: MutationEvidence = {
      version: 2, manifest: { version: 1, root: "a".repeat(64), bytes: 20_000_000, entries: 5000 },
      applied: 5000, retainedFiles: change === "omitted" ? 0 : 5000,
      omissions: change === "omitted" ? 5000 : 0, notApplied: 0,
      added: 5000, modified: 0, removed: 0,
      addedLines: 5000, removedLines: 0, conflictMarkers: 0,
      samples: [{ kind: "applied", path: "a.ts" }, { kind: "applied", path: "b.ts" }, { kind: "applied", path: "c.ts" }],
    }
    const rows = [
      { ...child("memory"), name: "memory", presentation: { name: "Memory", detail: "" }, mutationEvidence: evidence },
      { ...child("shell"), name: "bash", declaresMutation: true as const, mutationEvidence: evidence },
    ].map(compactGroupChild)
    const wire = { children: rows }
    expect(wire.children[0]?.presentation.detail).toBe("a.ts, b.ts, c.ts, and 4997 more files")
    expect(rowPresentation(wire.children[1]!, false)).toEqual({
      name: change === "added" ? "Write" : "Edit", detail: "a.ts, b.ts, c.ts, and 4997 more files",
    })
    for (const row of wire.children) {
      expect(row.mutationEvidence).toBe(evidence)
      expect(Object.hasOwn(row, "mutationChanges")).toBe(false)
      expect(Buffer.byteLength(JSON.stringify(row))).toBeLessThan(4096)
    }
  })

  it("defers output above the UTF-8 byte limit but keeps the exact limit inline", async () => {
    const content = "界".repeat(683)
    const block: ToolEntry = { ...child("bash"), name: "bash", content }
    const wire = projectFrontendOutputBlock(block)
    expect(wire).toEqual({ ...child("bash"), name: "bash", contentOmittedLines: 1 })
    expect(block.content).toBe(content)
    expect(await hydrateDerivedOutputBlockBody(indexOutputBlocks([block]), { blockId: `tool:${block.id}` })).toEqual({ blockId: `tool:${block.id}`, content })
    const small = { ...block, content: "y".repeat(2048) }
    expect(projectFrontendOutputBlock(small)).toBe(small)
  })

  it.each([
    {
      output: `${Array.from({ length: 400 }, (_, index) => `line ${index}`).join("\n")}\nFINAL SUMMARY\n`,
      content: `${Array.from({ length: 19 }, (_, index) => `line ${381 + index}`).join("\n")}\nFINAL SUMMARY\n`, contentOmittedLines: 381,
    },
    // A cut line keeps its end, starts on a whole character, and counts as omitted.
    { output: `${"界".repeat(1000)}FINAL SUMMARY`, content: `${"界".repeat(678)}FINAL SUMMARY`, contentOmittedLines: 1 },
    { output: `${"x".repeat(2048)}\n`, content: `${"x".repeat(2047)}\n`, contentOmittedLines: 1 },
    { output: `${"x".repeat(5000)}\nsummary\n`, content: "summary\n", contentOmittedLines: 1 },
  ])("keeps the bounded tail of a person's output over the byte limit", ({ output, content, contentOmittedLines }) => {
    const row = { ...personShellRow("person-shell:1", "make", { timestamp: 1, outcome: "completed", endedAt: 2 }, "Bash", "/work"), content: output }
    const wire = projectFrontendOutputBlock(row)
    expect(wire).toEqual({ ...row, content, contentOmittedLines })
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(2048)
  })

  it("defers even short disclosed input without losing the result or exposing the input on compact rows", async () => {
    const invocationBody = { content: "café", filetype: "text", presentation: "disclosure" as const }
    const block = { ...child("read"), invocationBody, content: "short result" }
    expect(projectFrontendOutputBlock(block)).toEqual({ ...child("read"), invocationBodyOmittedBytes: 5, content: block.content })
    expect(compactGroupChild(block)).toEqual(child("read"))
    expect(await hydrateDerivedOutputBlockBody(indexOutputBlocks([block]), { blockId: "tool:read" })).toEqual({
      blockId: "tool:read", invocationBody, content: block.content,
    })
  })

  it("ships only the image count on user rows and leaves plain text rows unchanged", () => {
    const plain = { kind: "userMessage" as const, id: "u1", content: "[Image #1]", timestamp: 1, pending: false, injected: false }
    expect(projectFrontendOutputBlock(plain)).toBe(plain)
    expect(projectFrontendOutputBlock({ ...plain, images: [{ mediaType: "image/png", data: "aGk=" }] })).toEqual({
      ...plain, imageCount: 1,
    })
  })

  it("leaves the images of an operation out of a card's compact row", () => {
    expect(compactGroupChild({ ...child("shot"), imageCount: 2, imageText: "[image: shot.png]\n[image: b.png]" })).toEqual(child("shot"))
  })

  it("ships the card's activity and count without reading child rows", () => {
    const undisclosedChild = child("undisclosed")
    const children = Array.from({ length: 500 }, () => undisclosedChild)
    for (let index = 0; index < children.length; index++) {
      Object.defineProperty(children, index, { get: () => { throw new Error("read an undisclosed child") } })
    }
    const group = agentGroup(children, 500)
    expect(projectFrontendOutputBlock(group)).toMatchObject({ children: [], totalToolCount: 500 })
    const wire = projectFrontendOutputBlock({ ...group, activity: { name: "Read", detail: "c1.ts" } })
    if (wire.kind !== "agentGroup") throw new Error("expected agent group")
    expect(wire.children).toEqual([])
    expect(wire).toMatchObject({ activity: { name: "Read", detail: "c1.ts" } })
    expect(wire.totalToolCount).toBe(500)
    expect(wire.agentType).toBe("explorer")
  })

  it("ships no tool rows of a workflow card, which draws its plan instead", () => {
    const children = Array.from({ length: 3 }, (_, i) => child(`c${i}`))
    const wire = projectFrontendOutputBlock(agentGroup(children, 3, "workflow"))
    if (wire.kind !== "agentGroup") throw new Error("expected agent group")
    expect(wire.children).toEqual([])
    expect(wire.totalToolCount).toBe(3)
  })

  it("ships compact tool rows without their bodies and names modified files as edits", async () => {
    const heavy: ToolEntry = {
      ...child("c0"), name: "bash", presentation: { name: "Bash", detail: "git diff" },
      content: "x".repeat(20_000), invocationBody: { content: "git diff", filetype: "sh" }, diff: "@@", filetype: "diff",
      contentOmittedLines: 3, invocationBodyOmittedBytes: 9, exitCode: 0,
    }
    const memory: ToolEntry = {
      ...child("c1"), name: "memory", presentation: { name: "Memory", detail: "" },
      mutationEvidence: await buildMutationDiffEvidence({ version: 1, files: [{ path: "notes.md", change: "modified", unifiedDiff: "@@ -1 +1 @@\n-a\n+b" }], omissions: [] }, "memory", async () => {}),
    }
    const shellMutation: ToolEntry = {
      ...child("c2"), name: "bash", presentation: { name: "Bash", detail: "python3 reshape.py" }, content: "reshaped", exitCode: 0, declaresMutation: true,
      mutationEvidence: await buildMutationDiffEvidence({ version: 1, files: [{ path: "src/a.ts", change: "modified", unifiedDiff: "@@ -1 +1 @@\n-a\n+b" }], omissions: [] }, "shell", async () => {}),
    }
    const wire = { children: [heavy, memory, shellMutation].map(compactGroupChild) }
    expect(wire.children[0]).toEqual({ kind: "tool", id: "c0", name: "bash", action: heavy.action, presentation: { name: "Bash", detail: "git diff" }, status: "completed", timestamp: 1, exitCode: 0 })
    // A row whose detail came from its mutation keeps that detail, stated once.
    expect(wire.children[1]).toEqual({ kind: "tool", id: "c1", name: "memory", action: memory.action, presentation: { name: "Memory", detail: "notes.md" }, status: "completed", timestamp: 1, mutationEvidence: memory.mutationEvidence })
    expect(wire.children[2]).toEqual({ kind: "tool", id: "c2", name: "bash", action: shellMutation.action, presentation: { name: "Bash", detail: "src/a.ts" }, status: "completed", timestamp: 1, exitCode: 0, declaresMutation: true, mutationEvidence: shellMutation.mutationEvidence })
    expect(rowPresentation(wire.children[2]!)).toEqual({ name: "Edit", detail: "src/a.ts" })
  })

  it("keeps a shell mutation's command, so a client names it running and then settled from its own status", () => {
    const running: ToolEntry = { ...child("c3"), name: "bash", presentation: { name: "Bash", detail: "python3 reshape.py" }, status: "pending", declaresMutation: true }
    const row = compactGroupChild(running)
    expect(row.presentation).toEqual({ name: "Bash", detail: "python3 reshape.py" })
    expect(rowPresentation(row, false)).toEqual({ name: "Edit", detail: "bash command is running…" })
    // A row the card stops resending settles on the client, which still holds the command.
    expect(rowPresentation({ ...row, status: "completed" }, false)).toEqual({ name: "Bash", detail: "python3 reshape.py" })
  })

  it("passes non-group blocks through unchanged", () => {
    const block: AnyBlock = { kind: "text", id: "t1", content: "hello", timestamp: 1 }
    expect(projectFrontendOutputBlock(block)).toBe(block)
  })
})
