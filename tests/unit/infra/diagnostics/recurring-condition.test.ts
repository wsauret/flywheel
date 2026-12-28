import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Log } from "../../../../src/infra/diagnostics/log"
import { resolveDebugLogDirectory } from "../../../../src/infra/diagnostics/debug-log"
import { recordRecurringCondition, type RecurringConditionReport } from "../../../../src/infra/diagnostics/recurring-condition"
import { temporaryDirectories } from "../../../helpers/directories"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

const temporaryDirectory = temporaryDirectories()
afterEach(async () => { await Log.closeGlobal() })

const DIGEST = "a".repeat(64)
const report: RecurringConditionReport = { level: "WARN", sessionId: "s1", digest: DIGEST, fields: { failedSessions: 1 } }

function record(projectRoot: string): void {
  recordRecurringCondition({ stateDir: projectStateDir(projectRoot), condition: "probe", message: "probe failed", clearedMessage: "probe cleared", log: Log.create({ service: "recurring-condition-test" }), report })
}

function activeSummary(projectRoot: string): { readonly payload: { readonly repeatScans: number; readonly firstSeen: number } } {
  return JSON.parse(readFileSync(join(resolveDebugLogDirectory({ stateDir: projectStateDir(projectRoot) }), "recurring-probe.jsonl"), "utf8"))
}

describe("recurring condition summary", () => {
  test("writes nothing while the thread's log has no destination", () => {
    const projectRoot = temporaryDirectory("recurring-condition-")
    record(projectRoot)
    expect(existsSync(resolveDebugLogDirectory({ stateDir: projectStateDir(projectRoot) }))).toBe(false)
  })

  test.each([
    ["an unparseable line", "not json\n"],
    ["a negative count", `${JSON.stringify({ ts: 1, type: "log.warn", payload: { digest: DIGEST, firstSeen: 1, repeatScans: -5 } })}\n`],
    ["a count that is text", `${JSON.stringify({ ts: 1, type: "log.warn", payload: { digest: DIGEST, firstSeen: 1, repeatScans: "4" } })}\n`],
    ["a digest of another shape", `${JSON.stringify({ ts: 1, type: "log.warn", payload: { digest: DIGEST.toUpperCase(), firstSeen: 1, repeatScans: 4 } })}\n`],
  ])("starts a fresh count over %s, past a pending file a killed process left", async (_name, stored) => {
    const projectRoot = temporaryDirectory("recurring-condition-")
    await Log.init({ stateDir: projectStateDir(projectRoot) })
    const logDir = resolveDebugLogDirectory({ stateDir: projectStateDir(projectRoot) })
    mkdirSync(logDir, { recursive: true })
    writeFileSync(join(logDir, "recurring-probe.jsonl"), stored)
    writeFileSync(join(logDir, "recurring-probe.pending"), "partial")
    record(projectRoot)
    expect(activeSummary(projectRoot).payload).toMatchObject({ repeatScans: 0 })
    expect(activeSummary(projectRoot).payload.firstSeen).toBeGreaterThan(1)
    expect(existsSync(join(logDir, "recurring-probe.pending"))).toBe(false)
    // A record it cannot trust is no earlier condition to keep as history.
    expect(readdirSync(logDir).filter((name) => name.includes("-recurring-probe-"))).toEqual([])
  })
})
