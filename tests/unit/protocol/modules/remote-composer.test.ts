import { describe, expect, it } from "bun:test"
import { moduleDomainReader } from "../../../../src/protocol/client/modules/module-domain.js"
import { EMPTY_REMOTE_VIEW, remoteDomain, remoteProtocol, REMOTE_COMMAND_NAME, REMOTE_SURFACE, type RuntimeRemoteView } from "../../../../src/protocol/modules/remote.js"
import { moduleComposerStatus, moduleRows } from "../../../../src/protocol/modules.js"

const paired: RuntimeRemoteView = { ...EMPTY_REMOTE_VIEW, connection: "connected", devices: [{ id: "phone", label: "Phone", pairedAt: 1, notifies: false, attached: false }] }
const read = (view: RuntimeRemoteView | undefined) => moduleDomainReader((domain) => domain.domain === "remote" ? view : undefined)
const label = (view: RuntimeRemoteView | undefined) => moduleComposerStatus(read(view), ["remote"], "terminal", [remoteProtocol])
const suffix = { text: "✓", tone: "success" } as const
const action = { kind: "surface", id: REMOTE_SURFACE } as const

describe("Remote composer presence", () => {
  it("stays absent before a view and while the machine has no paired device or active pairing", () => {
    expect(label(undefined)).toEqual([])
    expect(label(EMPTY_REMOTE_VIEW)).toEqual([])
    expect(label({ ...EMPTY_REMOTE_VIEW, connection: "connected" })).toEqual([])
  })

  it("shows the pairing state even before a device exists", () => {
    expect(label({ ...EMPTY_REMOTE_VIEW, pairing: { windowId: "window", code: "https://example.test/pair", expiresAt: 20 } })).toEqual([{ id: "remote", text: "pairing", action }])
  })

  it("keeps reachable metadata separate from the muted connection text", () => {
    expect(label(paired)).toEqual([{ id: "remote", text: "remote control", suffix, action }])
    expect(label({ ...paired, attachedClients: 2 })).toEqual([{ id: "remote", text: "2 remote", suffix, action }])
    expect(label({ ...paired, connection: "reconnecting" })).toEqual([{ id: "remote", text: "remote control…", action }])
    expect(label({ ...paired, connection: "off" })).toEqual([])
  })

  it("omits remote readings on web surfaces", () => {
    for (const view of [paired, { ...paired, attachedClients: 2 }, { ...EMPTY_REMOTE_VIEW, pairing: { windowId: "window", code: "https://example.test/pair", expiresAt: 20 } }]) {
      expect(moduleComposerStatus(read(view), ["remote"], "webview", [remoteProtocol])).toEqual([])
    }
  })

  // The machine's last reading stays on screen through a recovery, which
  // shows nothing. Once the runtime does not answer, that reading is no
  // longer current, and the relay may have dropped the machine with it, so
  // every reading of the domain says not attached (PI-REMOTE-004).
  it("reads the machine as not attached while the runtime does not answer, in the indicator and in the status rows", () => {
    const unanswered = (view: RuntimeRemoteView) => moduleDomainReader((domain) => domain.domain === "remote" ? view : undefined, () => false)
    const attached: RuntimeRemoteView = { ...paired, attachedClients: 1, devices: paired.devices.map((device) => ({ ...device, attached: true })) }
    for (const view of [paired, attached]) {
      expect(remoteProtocol.composer.status(unanswered(view))).toEqual([{ id: "remote", text: "remote control…", action }])
    }
    expect(moduleRows("status", unanswered(attached), ["remote"], [remoteProtocol])).toEqual([
      { id: "remote", label: "Remote access", value: "not attached; the relay dropped the machine · 1 paired, 0 attached", action },
    ])
    const dropped = { ...paired, connection: "reconnecting" as const, lastError: "Relay refused this machine" }
    expect(moduleRows("status", read(dropped), ["remote"], [remoteProtocol])[0]?.hint).toBe(dropped.lastError)
    expect(unanswered(attached)(remoteDomain)?.devices.map((device) => device.attached)).toEqual([false])
    expect(remoteProtocol.composer.status(unanswered({ ...paired, connection: "off" }))).toEqual([])
  })

  it("distinguishes the pairing destination from the remote access switch in Settings", () => {
    expect(moduleRows("settings", read(undefined), ["remote"], [remoteProtocol])).toEqual([])
    expect(moduleRows("settings", read(paired), ["remote"], [remoteProtocol])).toEqual([
      { id: "remote", topic: "Remote devices", tokens: ["remote", "pair", "phone"], label: `${REMOTE_COMMAND_NAME} pairing`, value: "1 paired", hint: "Pair devices and manage access to this machine", action },
    ])
  })

  it("removes retained status and chrome immediately when the selection disables the module", () => {
    expect(moduleRows("status", read(paired), ["remote"], [remoteProtocol])).toEqual([{ id: "remote", label: "Remote access", value: "Connected to relay · 1 paired, 0 attached", action }])
    expect(moduleRows("status", read({ ...paired, connection: "connecting" }), ["remote"], [remoteProtocol])[0]?.value).toBe("Connecting to relay · 1 paired, 0 attached")
    expect(moduleRows("status", read(EMPTY_REMOTE_VIEW), ["remote"], [remoteProtocol])[0]?.value).toBe("off")
    expect(moduleRows("status", read(paired), [], [remoteProtocol])).toEqual([])
    expect(moduleRows("settings", read(paired), [], [remoteProtocol])).toEqual([])
    expect(moduleComposerStatus(read(paired), [], "terminal", [remoteProtocol])).toEqual([])
  })
})
