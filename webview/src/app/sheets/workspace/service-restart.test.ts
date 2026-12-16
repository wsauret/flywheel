import assert from "node:assert/strict"
import { test } from "node:test"

import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import { restartNoSuccessorReason } from "../../../../../src/protocol/client/runtime/copy/service-restart-copy.js"
import { fakeRuntimeConnection } from "../../../test-support/runtime-connection-fixture.js"
import { restartService } from "./service-restart.js"

test("an unavailable service is never asked to restart", async () => {
  let requests = 0
  const connection = fakeRuntimeConnection({
    queries: { restartReadiness: () => ({ kind: "unavailable", serviceStart: "one", reason: "No starter" }) },
    mutations: { "service.restart": () => { requests++; return { ok: false, error: "Unexpected dispatch" } } },
  })
  await assert.rejects(restartService(connection), { message: "No starter" })
  assert.equal(requests, 0)
})

test("a restart whose old service left and whose successor never answers fails with the reason after its deadline", async () => {
  const dispatched = Promise.withResolvers<void>()
  const listeners = new Set<(state: RuntimeConnection["state"]) => void>()
  const connection = fakeRuntimeConnection({
    queries: { restartReadiness: () => ({ kind: "ready", serviceStart: "start-1" }) },
    mutations: { "service.restart": () => { dispatched.resolve(); return { ok: true } } },
  }, {
    onStateChange(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  })
  const restarted = restartService(connection, 20)
  await dispatched.promise
  assert.equal(listeners.size, 1)
  for (const listener of listeners) listener("recovering")

  await assert.rejects(restarted, { message: restartNoSuccessorReason(0) })
  assert.equal(listeners.size, 0)
})
