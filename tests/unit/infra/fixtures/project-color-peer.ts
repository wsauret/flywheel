import { parentPort, workerData } from "node:worker_threads"
import { changeProject, entryName } from "../../../../src/infra/projects/project-records.js"

const data: unknown = workerData
if (typeof data !== "object" || data === null || !("root" in data) || typeof data.root !== "string" || !("id" in data) || typeof data.id !== "string" || !("start" in data) || !(data.start instanceof SharedArrayBuffer)) throw new Error("Expected a project entry and a start signal")
const start = new Int32Array(data.start)
changeProject(data.root, entryName(data.id), (record) => {
  parentPort?.postMessage("editing", [])
  Atomics.wait(start, 0, 0, 2_000)
  // Give the other writer time to change the color before this one commits.
  Atomics.wait(start, 0, 1, 20)
  return { ...record, label: "Renamed" }
})
parentPort?.postMessage("saved", [])
