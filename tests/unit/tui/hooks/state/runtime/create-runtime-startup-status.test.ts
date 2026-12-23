import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"
import type { AttachedRuntimeClient, FrontendEvent, RuntimeStartupStatus } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { createRuntimeStartupStatus } from "../../../../../../src/tui/hooks/state/runtime/create-runtime-startup-status.js"
import { fakeLanes } from "../../../../../helpers/fake-lanes.js"

function fakeAppService() {
  let listener: ((event: FrontendEvent) => void) | null = null
  let unsubscribed = false
  const lanes = fakeLanes({ open: false })
  const service = {
    subscribe: (l: (event: FrontendEvent) => void) => {
      listener = l
      return () => { unsubscribed = true; listener = null }
    },
    onLane: lanes.onLane,
  } satisfies Pick<AttachedRuntimeClient, "subscribe" | "onLane">

  return {
    service,
    startup: (status: RuntimeStartupStatus) => listener?.({ type: "runtime.startup", status }),
    laneOpened: () => lanes.open(),
    isUnsubscribed: () => unsubscribed && lanes.listeners === 0,
  }
}

describe("createRuntimeStartupStatus", () => {
  it("tracks startup phases and keeps the first failure per attempt until a lane opens", () => {
    createRoot((dispose) => {
      const fake = fakeAppService()
      try {
        const status = createRuntimeStartupStatus({ appService: fake.service })
        expect(status()).toBeNull()
        fake.startup({ kind: "phase", label: "Preparing workspace state" })
        fake.startup({ kind: "phase", label: "Upgrading stored facts: memory facts", progress: { step: 10, total: 12 } })
        expect(status()).toEqual({ kind: "phase", label: "Upgrading stored facts: memory facts", progress: { step: 10, total: 12 } })

        fake.startup({ kind: "failed", error: "no such table: in_flight" })
        fake.startup({ kind: "failed", error: "44 | const insertContent = db.query(...)\nSQLiteError: no such table" })
        expect(status()).toEqual({ kind: "failed", error: "no such table: in_flight" })
        fake.startup({ kind: "phase", label: "Preparing workspace state" })
        fake.startup({ kind: "failed", error: "disk full" })
        expect(status()).toEqual({ kind: "failed", error: "disk full" })
        fake.laneOpened()
        expect(status()).toBeNull()
      } finally { dispose() }
      expect(fake.isUnsubscribed()).toBe(true)
    })
  })
})
