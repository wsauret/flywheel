import { describe, expect, test } from "bun:test"
import { moduleDisabledReason } from "../../../../src/protocol/runtime/module-ids.js"

describe("moduleDisabledReason", () => {
  test("names the list that turns each module on: disabled_modules for a default-on module, enabled_modules for a default-off one", () => {
    expect(moduleDisabledReason(["bash"])).toBe("bash is turned off. Turn it on in Settings, or remove it from disabled_modules in flywheel.toml")
    expect(moduleDisabledReason(["provider-google-antigravity"])).toBe("provider-google-antigravity is turned off. Turn it on in Settings, or add it to enabled_modules in flywheel.toml")
    expect(moduleDisabledReason(["bash", "provider-google-antigravity"])).toBe("bash, provider-google-antigravity are turned off. Turn them on in Settings, or remove bash from disabled_modules and add provider-google-antigravity to enabled_modules in flywheel.toml")
  })
})
