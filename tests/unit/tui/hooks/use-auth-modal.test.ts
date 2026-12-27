import { describe, expect, it } from "bun:test"
import { authStatusPresentation, providerModuleValue } from "../../../../src/tui/modals/auth/auth-status-presentation.js"

describe("shared auth status presentation", () => {
  it("classifies source and expiry without credentials", () => {
    expect(authStatusPresentation({ source: "stored_key", expired: false })).toEqual({ configured: true, text: "Connected", tone: "healthy" })
    expect(authStatusPresentation({ source: "oauth", expired: false })).toEqual({ configured: true, text: "Connected", tone: "healthy" })
    expect(authStatusPresentation({ source: "oauth", expired: true })).toEqual({ configured: true, text: "Expired", tone: "warning" })
    expect(authStatusPresentation({ source: "invalid", expired: false })).toEqual({ configured: false, text: "Needs attention", tone: "warning" })
    expect(authStatusPresentation({ source: "oauth", expired: false, catalog: { kind: "unavailable", reason: "authentication-invalid" } })).toEqual({ configured: true, text: "Needs attention", tone: "warning" })
    expect(authStatusPresentation({ source: "unconfigured", expired: false })).toEqual({ configured: false, text: "Not connected", tone: "muted" })
    expect(authStatusPresentation({ source: "keyless", expired: false })).toEqual({ configured: true, text: "No key needed", tone: "healthy" })
  })

  it("prefixes the status for Settings and uses Not connected for missing or unconfigured providers", () => {
    expect(providerModuleValue({ source: "oauth", expired: true })).toBe("On - Expired")
    expect(providerModuleValue({ source: "unconfigured", expired: false })).toBe("On - Not connected")
    expect(providerModuleValue(undefined)).toBe("On - Not connected")
  })
})
