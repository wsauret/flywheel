import type { CapabilityRequest } from "../../src/protocol/client/host/editor-host.js"

/** Replaces the page through the extension host. A commit names the last preparation of this page. */
export function editorClientReplacement(invoke: (request: CapabilityRequest) => Promise<void>, generation: number) {
  let transactionId = 0
  return {
    prepare: () => invoke({ name: "prepareReload", generation, transactionId: ++transactionId }),
    commit: () => invoke({ name: "commitReload", generation, transactionId }),
  }
}
