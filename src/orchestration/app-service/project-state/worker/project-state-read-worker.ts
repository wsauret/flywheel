import type { WorkerSelf } from "../../../../infra/process/workers/bun-worker-rpc.js"
import type { ProjectStateReadWorkerInit } from "../project-state-protocol.js"
import { runProjectStateReadWorker } from "./project-state-read-service.js"

declare const self: WorkerSelf

// The entry reads no module catalog, so it loads a tenth of the code of the shared Worker entry
// (cli/composition/worker-entry.ts), whose every role loads the module registries first.
globalThis.addEventListener("message", (event: MessageEvent<ProjectStateReadWorkerInit>) => { void runProjectStateReadWorker(self, event.data) }, { once: true })
