import type { DebugLogRecordInput } from "../../diagnostics/debug-log.js"
import { Log } from "../../diagnostics/log.js"
import { serveMethods } from "../workers/worker-methods.js"
import { servedPublication } from "./publication-steps.js"

// This thread opens no log file. Each answer carries the records of its step.
const records: DebugLogRecordInput[] = []
void Log.init({ forward: (record) => { records.push(record) } })
serveMethods(() => servedPublication(() => records.splice(0)))
