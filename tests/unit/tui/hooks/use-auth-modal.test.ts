import { describe, expect, it } from "bun:test"
import { authStatusPresentation } from "../../../../src/tui/modals/auth/auth-status-presentation.js"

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

})
