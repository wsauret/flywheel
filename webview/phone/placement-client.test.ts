import { expect, test } from "bun:test"

import type { ClientCommand } from "../../src/protocol/client/host/host-contract.js"
import { mountPerPlacement } from "./placement-client.js"
import { decodeInputReloadCheckpoint } from "../src/client/input/input-reload-checkpoint.js"
import type { NotificationAddress } from "../../src/protocol/modules/remote/notification-address.js"

test("input checkpoints belong to the selected runtime and placement, not the phone page or bundle", () => {
  const selected = { runtimeId: "machine", placementId: "windows" }
  const saved = { version: 1, scope: JSON.stringify(selected), composer: { sessionId: "chat", active: { text: "windows draft", attachments: [] }, drafts: {}, questions: {} } }
  expect(decodeInputReloadCheckpoint(saved, JSON.stringify({ ...selected, placementId: "wsl:Debian" }))).toBeUndefined()
  expect(decodeInputReloadCheckpoint(saved, JSON.stringify({ ...selected, runtimeId: "other-machine" }))).toBeUndefined()
  expect(decodeInputReloadCheckpoint(saved, JSON.stringify(selected))?.composer?.active.text).toBe("windows draft")
})

/** A relay whose choices the test makes, and a record of every client mount. */
function harness(address?: NotificationAddress) {
  let choose: (placementChanged: boolean) => void = () => {}
  const mounts: { readonly commands: ClientCommand[]; disposed: boolean; readonly initialSessionId?: string; readonly initialAttention?: boolean }[] = []
  const selected: unknown[] = []
  let selectedKey = ""
  const placement = mountPerPlacement(
    { capability: { select: (selection) => { selected.push(selection); const key = `${selection.runtimeId}:${selection.placementId}`; const changed = key !== selectedKey; selectedKey = key; choose(changed) } }, onSelectionChange(listener) { choose = listener; return () => {} } },
    (opened) => {
      const commands: ClientCommand[] = []
      const mount = { commands, disposed: false, ...(opened === undefined ? {} : { initialSessionId: opened.sessionId }), ...(opened?.attention ? { initialAttention: true } : {}) }
      mounts.push(mount)
      return { command: (command) => { mount.commands.push(command) }, dispose() { mount.disposed = true } }
    },
    address,
  )
  return { placement, mounts, selected, choose: (placementChanged: boolean) => choose(placementChanged) }
}

test("switching projects drops the notification session and reselecting keeps the new client and lane", () => {
  const { placement, mounts, choose } = harness({ sessionId: "run-1", selection: { runtimeId: "studio", placementId: "project" }, attention: false })
  const first = placement.handle
  choose(true)
  expect(mounts).toEqual([{ commands: [], disposed: true, initialSessionId: "run-1" }, { commands: [], disposed: false }])
  expect(placement.handle).not.toBe(first)
  // A reconnect would close a working lane and make every view read again (PI-REMOTE-007).
  const current = placement.handle
  choose(false)
  expect(placement.handle).toBe(current)
  expect(mounts).toHaveLength(2)
  expect(mounts[1]).toEqual({ commands: [{ type: "ensureConnected" }], disposed: false })
  placement.handle.command({ type: "openSurface", surface: "runtimes" })
  expect(mounts[1]?.commands).toEqual([{ type: "ensureConnected" }, { type: "openSurface", surface: "runtimes" }])
})

test("an open app selects the notification project before delivering attention, also to the same session", () => {
  const h = harness()
  const address = { sessionId: "chat", selection: { runtimeId: "studio", placementId: "project" }, attention: true }
  h.placement.openAddress(address)
  expect(h.selected).toEqual([address.selection])
  expect(h.mounts).toHaveLength(2)
  expect(h.mounts[1]).toEqual({ commands: [], disposed: false, initialSessionId: "chat", initialAttention: true })
  h.placement.openAddress(address)
  expect(h.mounts[1]?.commands).toEqual([{ type: "ensureConnected" }, { type: "attendQuestion", sessionId: "chat" }])
})
