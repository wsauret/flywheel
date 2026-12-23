import { describe, expect, it } from "bun:test"
import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"
import { DEFAULT_ESTIMATE, estimateFrontendOutputBlockRows } from "../../../../../src/tui/transcript/transcript-store/output-height-estimates.js"
import { buildMutationDiffEvidence } from "../../../../../src/infra/substrate/file-mutations/mutation-diff-evidence.js"

describe("TUI output height estimates", () => {
  it("counts text line breaks at face value: each one is a rendered row", () => {
    const text = { kind: "text", id: "text-1", content: "a\nb\nc\n", timestamp: 1 } as const
    expect(estimateFrontendOutputBlockRows(text, false)).toBe(4)
  })

  it("estimates thinking and metadata blocks by kind instead of content rows", () => {
    const large = "row\n".repeat(200)
    const thinking: FrontendOutputBlock = { kind: "thinking", id: "thinking-1", content: large, status: "completed", timestamp: 1, completedAt: 2 }
    const group: FrontendOutputBlock = { kind: "agentGroup", containerKind: "subagent", id: "group-1", toolUseId: "group-1", totalToolCount: 0, label: "Agent", description: large, status: "completed", children: [], timestamp: 1 }

    expect(estimateFrontendOutputBlockRows(thinking, false)).toBe(4)
    expect(estimateFrontendOutputBlockRows(group, false)).toBe(DEFAULT_ESTIMATE)
  })

  it("reserves no space for queued messages unless they are received commands", () => {
    const large = "row\n".repeat(20)
    const queued = { kind: "userMessage" as const, id: "msg", content: large, timestamp: 1, pending: true, injected: false }
    expect(estimateFrontendOutputBlockRows(queued, true)).toBe(0)
    const from = { sessionId: "sender", name: "chat", relation: "other" as const }
    expect(estimateFrontendOutputBlockRows({ ...queued, from }, true)).toBe(DEFAULT_ESTIMATE)
    expect(estimateFrontendOutputBlockRows({ ...queued, from, pending: false }, true)).toBe(DEFAULT_ESTIMATE)
  })

  it("keeps grouped calls at the summary estimate even with lengthy output", () => {
    const bash: FrontendOutputBlock = { kind: "tool", id: "tool-1", name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: "bun run test" }, status: "completed", timestamp: 1, content: "row\n".repeat(20) }
    expect(estimateFrontendOutputBlockRows(bash, true)).toBe(DEFAULT_ESTIMATE)
  })

  it("keeps reference-backed mutation previews stable before lazy windows arrive", () => {
    const mutationEvidence: NonNullable<Extract<FrontendOutputBlock, { kind: "tool" }>["mutationEvidence"]> = {
      version: 2, manifest: { version: 1, root: "a".repeat(64), bytes: 20_000_000, entries: 5000 },
      applied: 5000, retainedFiles: 5000, omissions: 0, notApplied: 0,
      added: 5000, modified: 0, removed: 0, addedLines: 5000, removedLines: 0, conflictMarkers: 0,
      samples: [{ kind: "applied", path: "large.ts" }],
    }
    const memory: FrontendOutputBlock = {
      kind: "tool", id: "reference", name: "memory", action: "ui_meta", presentation: { name: "Memory", detail: "" },
      status: "completed", timestamp: 1, mutationEvidence,
      content: "captured\noutput", diff: "@@ -1 +1 @@\n-before\n+after",
    }
    expect(estimateFrontendOutputBlockRows(memory, true)).toBe(DEFAULT_ESTIMATE)
    expect(estimateFrontendOutputBlockRows({ ...memory, content: undefined, diff: undefined }, true)).toBe(DEFAULT_ESTIMATE)
  })

  it("keeps a collapsed review mutation at the summary-row estimate", async () => {
    const notice: FrontendOutputBlock = {
      kind: "system", id: "notice-1", message: "Updated skill: provider-quirks.", timestamp: 1,
      mutationEvidence: await buildMutationDiffEvidence({ version: 1, files: [{ path: "SKILL.md", change: "modified", unifiedDiff: "@@ -1,2 +1,2 @@\n-a\n+b" }], omissions: [] }, "review", async () => {}),
    }

    expect(estimateFrontendOutputBlockRows(notice, false)).toBe(DEFAULT_ESTIMATE)
  })

  it("does not reserve a preview for the hidden lines of a compact watch notice", () => {
    const watch = { processId: "bash-bg-1", description: "tail -f app.log", kind: "event" } as const
    const notice: FrontendOutputBlock = { kind: "system", id: "watch:bash-bg-1", message: "ERROR\n".repeat(20), timestamp: 1, watch }
    expect(estimateFrontendOutputBlockRows(notice, false)).toBe(DEFAULT_ESTIMATE)
  })

  it("counts invocation-body source lines with the first line sharing the header row", () => {
    const codeBlock = (content: string): FrontendOutputBlock => ({ kind: "tool", id: "tool-9", name: "code", action: "shell_exec", presentation: { name: "Code", detail: "" }, status: "completed", timestamp: 1, invocationBody: { content, filetype: "javascript" } })

    expect(estimateFrontendOutputBlockRows(codeBlock("return 1"), false)).toBe(DEFAULT_ESTIMATE)
    expect(estimateFrontendOutputBlockRows(codeBlock("const a = 1\nconst b = 2\nreturn a + b\n"), false)).toBe(4)
    const disclosed = { ...codeBlock(""), invocationBody: { content: "line\n".repeat(100), filetype: "text", presentation: "disclosure" as const } }
    expect(estimateFrontendOutputBlockRows(disclosed, false)).toBe(DEFAULT_ESTIMATE)
  })
})
