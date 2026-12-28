import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { DebugLog } from "../../../src/infra/diagnostics/debug-log.js"
import { inWindow, readDebugLogRecords } from "../../release/lib/debug-log-reader.js"
import { temporaryDirectories } from "../../helpers/directories.js"
import { projectStateDir } from "../../../src/infra/platform/files/project-state-directory.js"

const temporaryWorkspace = temporaryDirectories()

test("readDebugLogRecords sorts valid records by time, preserves writer identity and includes both window endpoints", async () => {
  const workDir = temporaryWorkspace("fw-release-log-")
  expect(readDebugLogRecords(workDir)).toEqual([])
  try {
    await DebugLog.init({ stateDir: projectStateDir(workDir) })
    DebugLog.record({ type: "startup.finished", payload: {} })
  } finally {
    await DebugLog.close()
  }
  writeFileSync(join(workDir, ".flywheel", "log", "unrecognized-name.jsonl"), [
    JSON.stringify({ ts: 200, type: "log.info" }),
    "{truncated line",
    JSON.stringify({ type: "no-ts" }),
    JSON.stringify({ ts: 100, type: "log.info" }),
    JSON.stringify({ ts: 300, type: "log.info" }),
  ].join("\n"))
  const records = readDebugLogRecords(workDir)
  expect(records.map(({ ts, pid }) => [ts, pid])).toEqual([
    [100, undefined], [200, undefined], [300, undefined], [expect.any(Number), String(process.pid)],
  ])
  expect(inWindow(records, 100, 200).map((record) => record.ts)).toEqual([100, 200])
})
