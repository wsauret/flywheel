import { describe, expect, it } from "bun:test"
import { contractReadRow, getToolDisplay, resolveToolRowPresentation } from "../../../../../../src/infra/substrate/output/tools/tool-display-registry.js"
import { foldCallRows, mergeableRead, readRowLabel, readRowPath, toolGroupSummaryParts, toolRunCategoryFor, type RunRow } from "../../../../../../src/protocol/client/chat/transcript/tool-run-category.js"
import type { FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import type { ToolInput } from "../../../../../../src/infra/substrate/output/tools/detail-helpers.js"

describe("toolRunCategoryFor", () => {
  it("folds reads, listings, and searches into explore and shell, bookkeeping, and benchmark calls into exec", () => {
    expect(toolRunCategoryFor({ name: "read", action: "file_read" })).toBe("explore")
    expect(toolRunCategoryFor({ name: "list", action: "list" })).toBe("explore")
    expect(toolRunCategoryFor({ name: "search", action: "search" })).toBe("explore")
    expect(toolRunCategoryFor({ name: "bash", action: "shell_exec" })).toBe("exec")
    for (const name of ["message_session", "checkpoint_replace", "memory", "skill_manage", "papercut_log", "process", "benchmark"]) {
      expect(toolRunCategoryFor({ name, action: getToolDisplay(name).action })).toBe("exec")
    }
  })

  it("groups web searches, historical subagent calls and unknown tools", () => {
    expect(toolRunCategoryFor({ name: "web", action: "web_search" })).toBe("explore")
    expect(toolRunCategoryFor({ name: "subagent", action: "task_subagent" })).toBe("exec")
    expect(toolRunCategoryFor({ name: "mystery", action: getToolDisplay("mystery").action })).toBe("exec")
  })

  it("stands changes and handoffs alone whether they run directly or inside a script", () => {
    for (const runCategoryOverride of [undefined, "execute"] as const) {
      expect(toolRunCategoryFor({ name: "bash", action: "shell_exec", declaresMutation: true, status: "pending", runCategoryOverride })).toBeNull()
      expect(toolRunCategoryFor({ name: "edit", action: "file_edit", runCategoryOverride })).toBeNull()
      expect(toolRunCategoryFor({ name: "skill_manage", action: getToolDisplay("skill_manage").action, fileChangeKind: "create", runCategoryOverride })).toBeNull()
      expect(toolRunCategoryFor({ name: "write", action: "file_write", runCategoryOverride })).toBeNull()
      expect(toolRunCategoryFor({ name: "handoff", action: getToolDisplay("handoff").action, runCategoryOverride })).toBeNull()
    }
  })

  it("lets the execute override and the script carrier win over the action", () => {
    expect(toolRunCategoryFor({ name: "read", action: "file_read", runCategoryOverride: "execute" })).toBe("execute")
    expect(toolRunCategoryFor({ name: "code", action: getToolDisplay("code").action })).toBe("execute")
    expect(toolRunCategoryFor({ name: "code", action: "shell_exec" })).toBe("execute")
  })

  // PI-AGENT-131: a read of a short-form tool's contract runs nothing, so it explores whatever its tool is.
  it("folds a contract read under explore, also for the code tool and a bookkeeping tool", () => {
    expect(toolRunCategoryFor({ name: "code", action: "search" })).toBe("explore")
    expect(toolRunCategoryFor({ name: "memory", action: "search" })).toBe("explore")
  })
})

describe("mergeableRead", () => {
  function call(name: string, input: ToolInput): FrontendToolEntry {
    return {
      kind: "tool", id: `${name}:${JSON.stringify(input)}`, timestamp: 1, status: "completed", name,
      action: getToolDisplay(name).action, ...resolveToolRowPresentation(name, input, "/work"),
    }
  }

  it("groups by the read operation, even when actions or tool names coincide", () => {
    const resource = { ...call("skill", { action: "resource", skill_id: "dev", path: "ref/example.md", offset: 20 }), linkUri: "file:///work/ref/example.md" }
    const rows = foldCallRows([
      call("skill", { action: "load", skill_id: "dev" }), call("skill", { action: "load", skill_id: "docs" }),
      resource, call("skill", { action: "resource", skill_id: "dev", path: "b.md" }),
      call("checkpoint_read", {}), call("checkpoint_read", { section: "nextStep" }),
      call("recall", {}), call("recall", { from: 5 }), call("recall", { action: "read", expand: [7] }),
      { ...call("code", {}), ...contractReadRow("code") }, { ...call("list", {}), ...contractReadRow("list") },
      call("read", { path: "src/a.ts:1-5" }), { ...call("read", { path: "src/a.ts", offset: 6 }), runCategoryOverride: "execute" },
    ])
    expect(rows.map(row => row.kind === "callLine" ? row.presentation.detail : null)).toEqual([
      "dev, docs", "example.md, b.md", "Overview, Next step",
      "recent history, from 5, expand 7", "code tool contract, list tool contract", "a.ts, a.ts",
    ])
    expect(readRowPath(resource)).toBeUndefined()
    expect(readRowLabel(resource)).toBe("dev/ref/example.md | offset 20")
  })

  it("does not merge list, search, bookkeeping or execution calls", () => {
    for (const entry of [
      call("skill", { action: "list", query: "dev" }), call("skill", { action: "child-run", skill_id: "dev" }),
      call("recall", { action: "list" }), call("recall", { scope: "project" }), call("recall", { query: "recent history" }),
      call("checkpoint_replace", { section: "nextStep" }), call("code", {}), call("mcp__server__read", { path: "src/a" }),
    ]) expect(mergeableRead(entry)).toBe(false)
  })

  it("is a read that names something", () => {
    expect(mergeableRead({ action: "file_read", presentation: { name: "Read", detail: "a.ts" }, status: "completed" })).toBe(true)
    expect(mergeableRead({ action: "file_read", presentation: { name: "Read", detail: "" }, status: "streaming" })).toBe(true)
    expect(mergeableRead({ action: "file_read", presentation: { name: "Load Skill", detail: "" }, status: "completed" })).toBe(false)
    expect(mergeableRead({ action: "search", presentation: { name: "Search", detail: "" }, status: "streaming" })).toBe(false)
    expect(mergeableRead({ presentation: { name: "Read", detail: "a.ts" }, status: "completed" })).toBe(false)
  })
})

describe("repeated calls", () => {
  let calls = 0
  /** A row as the projector builds it. `result` is what the call's result adds to its text. */
  function call(name: string, input: ToolInput, status: "completed" | "pending" | "streaming" | "interrupted" = "completed", result?: string): FrontendToolEntry {
    return {
      kind: "tool", id: `call-${calls++}`, timestamp: 1, status, name, action: getToolDisplay(name).action,
      ...resolveToolRowPresentation(name, input, "/work", result === undefined ? undefined : { targetDescription: result }),
    }
  }
  const bash = (summary: string, status?: Parameters<typeof call>[2]) => call("bash", { summary, command: "true" }, status)
  const model = (label: string, status?: Parameters<typeof call>[2]) => call("llm", { label }, status, status === "pending" ? undefined : "gpt-6.2-sol")
  /** The text that a client shows for each row. */
  const shown = (rows: readonly RunRow[]) => rows.map(row => row.kind === "callLine"
    ? [row.presentation.name, row.presentation.detail, row.count, row.ending, row.failures].filter(Boolean).join(" ")
    : `${row.presentation.name} ${row.presentation.summary ?? row.presentation.detail}`.trim())
  const texts = (entries: readonly FrontendToolEntry[]) => shown(foldCallRows(entries))

  it("counts identical calls but not calls with only the same opening words from the second on", () => {
    expect(texts(Array.from({ length: 50 }, () => bash("Query the session's facts")))).toEqual(["Bash Query the session's facts ×50"])
    expect(texts([bash("Run the unit tests"), bash("Run the linter")])).toEqual(["Bash Run the unit tests", "Bash Run the linter"])
    expect(texts([bash("Run the unit tests"), bash("Runs differ")])).toEqual(["Bash Run the unit tests", "Bash Runs differ"])
    expect(texts([call("list_sessions", {}), call("list_sessions", {})])).toEqual([`${call("list_sessions", {}).presentation.name} ×2`])
  })

  it("keeps a shared ending after the count while later calls still run", () => {
    const answered = Array.from({ length: 208 }, (_, index) => model(`report ${(index * 7919).toString(16).padStart(12, "0")}`))
    expect(texts([...answered, model("report 234abc987def", "pending")])).toEqual(["Model Call report ×209 (gpt-6.2-sol)"])
    expect(texts([model("report", "completed"), model("report", "completed")])).toEqual(["Model Call report ×2 (gpt-6.2-sol)"])
    expect(texts([bash("Deploy api to staging"), bash("Deploy app to staging")])).toEqual(["Bash Deploy … to staging ×2"])
  })

  it("never cuts a quoted or bracketed part in two", () => {
    expect(texts([
      call("fetch", { url: "https://one.dev/a" }, "completed", "200, 1 KB"), call("fetch", { url: "https://one.dev/b" }, "completed", "200, 9 KB"),
    ])).toEqual(["Fetch GET ×2"])
    expect(texts([call("search", { pattern: "read fold", path: "src" }), call("search", { pattern: "read run", path: "src" })])).toHaveLength(2)
  })

  it("keeps the sixteen commands of a mixed script on their own rows", () => {
    // Four calls in the second closed batch were not visible in the capture.
    const names = [
      "Check changed test fixtures for mixed call counts", "Start isolated terminal for the session checks",
      "Start isolated web client with scripted tools", "Verify synthetic account isolation and proxy refusal",
      "Check staged launch directories for readiness", "Inspect isolated terminal output before readiness",
      "Check both isolated clients before scripted input", "Exercise terminal sessions and grouped tool calls",
      "Measure web titles, failures and group headings", "Diagnose why the capture harness did not attach",
      "Inspect the service startup log", "Compare client settings", "Clear temporary state", "Restart both clients",
      "Exercise terminal sessions and grouped tool calls", "Measure web titles, failures and group headings",
    ]
    const commands = names.map((name, index) => ({ ...bash(name), background: index === 1 || index === 2, exitCode: index === 3 ? 1 : 0 }))
    expect(foldCallRows(commands)).toEqual(commands)
  })

  it("counts numbers and identifiers as one changeable part of a name", () => {
    expect(texts(Array.from({ length: 121 }, (_, index) => bash("Second coder " + index)))).toEqual(["Bash Second coder ×121"])
    expect(texts([bash("Check 9173bebb-2832-4934-ae58-49ecf33b9971"), bash("Check aaaa0000-bbbb-cccc-dddd-123456789abc")])).toEqual(["Bash Check ×2"])
    expect(texts([bash("Check cafe"), bash("Check beef")])).toEqual(["Bash Check cafe", "Bash Check beef"])
  })

  it.each([
    ["abcdefgh", "abcdxfgh", ["Bash abcdefgh ×2"]],
    ["abcdefgh", "xbcdxfgh", ["Bash abcdefgh ×2"]],
    ["abcdefgh", "xbcdxfgy", ["Bash abcdefgh", "Bash xbcdxfgy"]],
    ["abcde", "abcxy", ["Bash abcde", "Bash abcxy"]],
    ["ls", "cd", ["Bash ls", "Bash cd"]],
    ["cat", "cut", ["Bash cat", "Bash cut"]],
    ["Inspect staging", "Inspect staggings", ["Bash Inspect ×2"]],
    ["Check price 1 merge inputs", "Check price 200 merge inputs", ["Bash Check price … merge inputs ×2"]],
  ] as const)("compares %s with %s", (left, right, expected) => {
    expect(texts([bash(left), bash(right)])).toEqual([...expected])
  })

  it("compares with the first name, not the nearest neighbor", () => {
    expect(texts([bash("abcdefgh"), bash("xbcdefgy"), bash("xxcdefgy")])).toEqual(["Bash abcdefgh ×2", "Bash xxcdefgy"])
  })

  it.each([
    ["AABAB", ["A ×3", "B ×2"]],
    ["ABABA", ["A ×3", "B ×2"]],
    ["ABABAAB", ["A ×4", "B ×3"]],
    ["ABCAB", ["A", "B", "C", "A", "B"]],
    ["ABCABCA", ["A ×3", "B ×2", "C ×2"]],
    ["ABCDABCD", ["A ×2", "B ×2", "C ×2", "D ×2"]],
    ["ABABCAB", ["A ×2", "B ×2", "C", "A", "B"]],
  ] as const)("folds only consecutive rounds of %s", (sequence, expected) => {
    expect(texts([...sequence].map(name => bash(name)))).toEqual(expected.map(name => "Bash " + name))
  })

  it("keeps failures and the running call on their own lines across tools", () => {
    const running = bash("Compare results", "pending")
    const rows = foldCallRows([bash("Compare results"), model("report"), failed(bash("Compare results")), model("report"), running])
    expect(shown(rows)).toEqual(["Bash Compare results ×3 (1 failed)", "Model Call report ×2 (gpt-6.2-sol)"])
    expect(rows[0]).toMatchObject({ status: "active", running })
  })

  it("does not treat different reads between calls as a cycle", () => {
    const entries = [call("read", { path: "config.toml" }), bash("Check"), call("read", { path: "parser.ts" }), bash("Check")]
    expect(foldCallRows(entries)).toEqual(entries)
  })

  it("gives a waiting call its own row between two lines", () => {
    const query = () => bash("Query facts")
    const waiting: FrontendToolEntry = { ...query(), status: "blocked", statusMessage: "Held" }
    const rows = foldCallRows([query(), query(), waiting, query(), query(), query()])
    expect(shown(rows)).toEqual(["Bash Query facts ×2", "Bash Query facts", "Bash Query facts ×3"])
    expect(rows[1]).toBe(waiting)
  })

  const failed = (entry: FrontendToolEntry, errorMessage = "No such table"): FrontendToolEntry => ({ ...entry, status: "error", errorMessage })

  it("counts failed calls in their line wherever they stand, and states how many failed", () => {
    const measure = () => bash("Measure one folder")
    // The failures of one script stand alone, in pairs and in longer runs between its other calls.
    const script = Array.from({ length: 390 }, (_, index): FrontendToolEntry =>
      index % 13 === 7 ? { ...measure(), exitCode: 1 } : index === 100 ? { ...measure(), exitCode: 124 } : measure())
    expect(texts(script)).toEqual(["Bash Measure one folder ×390 (31 failed)"])
    for (const order of ["xoo", "oxo", "oox", "xxo", "xxx"]) {
      const mixed = [...order].map((mark, index) => mark === "o" ? measure() : index % 2 ? failed(measure()) : { ...measure(), exitCode: 2 })
      expect(texts(mixed)).toEqual([`Bash Measure one folder ×3 (${order.replaceAll("o", "").length} failed)`])
      const [line] = foldCallRows(mixed)
      expect(line).toMatchObject({ kind: "callLine", status: "completed", members: mixed })
      expect(line).not.toHaveProperty("errorMessage")
    }
    expect(texts([measure(), { ...measure(), exitCode: 1, noMatch: true }])).toEqual(["Bash Measure one folder ×2"])
  })

  it("joins a failed call by the text of its row, as any other call", () => {
    const unlike = [bash("Run the unit tests"), failed(bash("Check types")), bash("List files"), bash("Commit")]
    expect(texts(unlike.slice(0, 3))).toEqual(["Bash Run the unit tests", "Bash Check types", "Bash List files"])
    expect(texts(unlike)).toEqual(["Bash Run the unit tests", "Bash Check types", "Bash List files", "Bash Commit"])
    expect(texts([bash("Run the linter"), failed(bash("Run the unit tests"))])).toEqual(["Bash Run the linter", "Bash Run the unit tests"])
    // A model call that failed names no model, which leaves the ending of the others as it is.
    expect(texts([model("report a"), failed(model("report b", "pending")), model("report c")])).toEqual(["Model Call report ×3 (gpt-6.2-sol) (1 failed)"])
  })

  it("keeps a running call in its line when it fails, also before its text arrived", () => {
    const query = (status?: "pending") => bash("Query facts", status)
    expect(foldCallRows([query(), failed(query()), query("pending")])[0]).toMatchObject({ status: "active", failures: "(1 failed)" })
    const unnamed = call("bash", {}, "pending")
    for (const [before, after] of [[[query()], []], [[], [query()]], [[query(), query()], [query()]]]) {
      const around = (settling: FrontendToolEntry) => [...before!, settling, ...after!]
      const [line, ...others] = texts(around(unnamed))
      expect(others).toEqual([])
      expect(texts(around(failed(unnamed, "A command is required")))).toEqual([`${line} (1 failed)`])
    }
  })

  // PI-INTERACTION-224
  it("leaves a failed edit, write, handoff, question or launch the row that states its reason", () => {
    const launch = (id: string): FrontendToolEntry => ({ ...failed(call("subagent", {}), "Refused"), id, name: "refused_launch", action: "ui_meta", presentation: { name: "Subagent", detail: "[Explorer] Find the loader" } })
    const twice = (entry: FrontendToolEntry) => [entry, { ...entry, id: `${entry.id}-again` }]
    for (const pair of [
      twice(failed(call("edit", { path: "src/a.ts" }))), twice(failed(call("write", { path: "src/a.ts" }))),
      twice({ ...failed(call("skill_manage", { name: "docs" })), fileChangeKind: "create" }),
      twice(failed(call("handoff", { summary: "Done" }))), twice(failed(call("ask_user", {}))), [launch("one"), launch("two")],
      // A launch that a script makes is a call of its tool.
      twice({ ...failed(call("subagent", { persona: "explorer", description: "Find the loader" })), runCategoryOverride: "execute" }),
      twice({ ...failed(call("workflow", { path: "port.workflow.yaml" })), runCategoryOverride: "execute" }),
    ]) expect(foldCallRows(pair)).toEqual(pair)
  })

  it("gives background work its own row, which holds its Stop", () => {
    const query = () => bash("Serve the app")
    expect(texts([query(), { ...query(), background: true }, query()])).toHaveLength(3)
    expect(texts([query(), { ...query(), watchCommand: { processId: "p", lineCount: 1 } }])).toHaveLength(2)
  })

  it("ends a line at another tool, a message shown as a call, and a notice", () => {
    const query = () => bash("Query facts")
    expect(texts([query(), query(), call("list", { path: "src" }), query(), query()])).toEqual(["Bash Query facts ×2", expect.stringContaining("List"), "Bash Query facts ×2"])
    const received = { ...query(), disclosureId: "userMessage:m" }
    expect(foldCallRows([received, { ...received, id: "next" }])).toHaveLength(2)
  })

  it("keeps the first call's identity from its single row through every call that joins", () => {
    const loop = Array.from({ length: 5 }, () => bash("Query facts"))
    const lines = [2, 3, 5].map(length => foldCallRows(loop.slice(0, length))[0])
    expect(lines.map(line => line?.id)).toEqual(Array.from({ length: 3 }, () => `tool:${loop[0]?.id}`))
    const mixed = [bash("Check types"), bash("List files"), bash("Check types"), bash("List files")]
    expect(foldCallRows(mixed)[0]?.id).toBe(`tool:${mixed[0]?.id}`)
  })

  it("runs while a call runs, then states an interruption", () => {
    const line = (...entries: FrontendToolEntry[]) => {
      const [row] = foldCallRows(entries)
      if (row?.kind !== "callLine") throw new Error("expected one line")
      return row
    }
    const running = bash("Query facts", "pending")
    expect(line(bash("Query facts", "interrupted"), running)).toMatchObject({ status: "active", running })
    expect(line(running, bash("Query facts", "streaming")).running).toBeUndefined()
    expect(line(bash("Query facts"), bash("Query facts", "interrupted"))).toMatchObject({ status: "interrupted", count: "×2" })
    expect(line(bash("Query facts"), bash("Query facts")).status).toBe("completed")
  })

  it("lets a call join before its text arrives, so no row shows first and then folds", () => {
    expect(texts([call("llm", {}, "completed", "gpt-6.2-sol"), call("llm", {}, "pending")])).toEqual(["Model Call gpt-6.2-sol ×2"])
    const typed = (command: string) => call("bash", { command }, "streaming")
    const log = [call("bash", { command: "git log --oneline" }), call("bash", { command: "git log --oneline" })]
    expect(texts([...log, typed("git lo")])).toEqual(["Bash git log --oneline ×3"])
    expect(texts([...log, typed("git status --sho")])).toEqual(["Bash git log --oneline ×2", "Bash git status --sho"])
    expect(texts([...log, typed("")])).toEqual(["Bash git log --oneline ×3"])
  })

  it("does not change what the heading counts", () => {
    const entries = [...Array.from({ length: 50 }, () => bash("Query facts")), model("report 1"), model("report 2")]
    expect(texts(entries)).toHaveLength(2)
    expect(toolGroupSummaryParts(entries).commands).toBe(52)
  })
})

describe("readRowPath", () => {
  it("reads the path of the file a read row linked, and none for a resource or another tool", () => {
    expect(readRowPath({ action: "file_read", linkUri: "file:///work/docs/My%20Notes.md" })).toBe("/work/docs/My Notes.md")
    expect(readRowPath({ action: "file_read", linkUri: "file:///C:/work/a.ts" })).toBe("C:/work/a.ts")
    expect(readRowPath({ action: "file_read", linkUri: "file:///C:/work/a.ts:5-9,11+2:raw" })).toBe("C:/work/a.ts")
    expect(readRowPath({ action: "file_read" })).toBeUndefined()
    expect(readRowPath({ action: "search", linkUri: "file:///work/a.ts" })).toBeUndefined()
  })
})
