import { expect, test } from "bun:test"
import { createProcessDiagnosticReader, relayProcessDiagnostic } from "../../../../../src/infra/process/kernel/process-diagnostic-reader.js"

test("classifies split service markers independently for each stream", () => {
  const records: unknown[] = []
  const stdout = createProcessDiagnosticReader((_line, record) => records.push(record))
  const stderr = createProcessDiagnosticReader((_line, record) => records.push(record))
  stdout('{"ts":5,"type":"log.info","payload":{"service":"process-')
  stderr('{"payload":{"service":"process-watchdog"}}\n')
  stdout('termination","container":42}}\n{"payload":{"container":42}}\nordinary "service":"process-termination"\n')
  expect(records).toStrictEqual([
    { type: undefined, ts: undefined, payload: { service: "process-watchdog" } },
    { type: "log.info", ts: 5, payload: { service: "process-termination", container: 42 } },
    undefined,
    undefined,
  ])
})

test("keeps every complete record in a coalesced batch larger than the remainder bound", () => {
  const services: Array<string | undefined> = []
  const read = createProcessDiagnosticReader((_line, record) => services.push(record?.payload.service))
  const records = ["process-guardian", "process-termination", "command-supervisor", "process-supervisor"]
  read(records.map((service) => JSON.stringify({ payload: { service, message: "x".repeat(2000) } })).join("\n") + "\n")
  expect(services).toEqual(records)
  read('{"payload":{"service":"oversized"}}'.padEnd(5000))
  read('\n{"payload":{"service":"process-guardian"}}\n')
  expect(services.slice(-2)).toEqual([undefined, "process-guardian"])
})

test("relays a record at the level its writer gave it, with the time its writer recorded it", () => {
  const relayed: Array<[string, unknown, unknown]> = []
  const logger = {
    debug: (message: string, extra?: { readonly [key: string]: unknown }) => { relayed.push(["debug", message, extra]) },
    info: (message: string, extra?: { readonly [key: string]: unknown }) => { relayed.push(["info", message, extra]) },
    warn: (message: string, extra?: { readonly [key: string]: unknown }) => { relayed.push(["warn", message, extra]) },
    error: (message: string, extra?: { readonly [key: string]: unknown }) => { relayed.push(["error", message, extra]) },
  }
  const read = createProcessDiagnosticReader((_line, record) => { if (record) relayProcessDiagnostic(logger, record, { supervisorPid: 7 }) })
  read([
    { ts: 100, type: "log.warn", payload: { service: "process-termination", message: "container killed", container: 42 } },
    { ts: 200, type: "log.debug", payload: { service: "command-supervisor", message: "lease renewed" } },
    { type: "process.fact", payload: { service: "process-watchdog", message: "watched" } },
  ].map((record) => JSON.stringify(record)).join("\n") + "\n")
  expect(relayed).toEqual([
    ["warn", "container killed", { service: "process-termination", container: 42, sourceTs: 100, supervisorPid: 7 }],
    ["debug", "lease renewed", { service: "command-supervisor", sourceTs: 200, supervisorPid: 7 }],
    ["info", "watched", { service: "process-watchdog", supervisorPid: 7 }],
  ])
})
