import assert from "node:assert/strict"
import { describe, test } from "node:test"

import {
  addDefaultExtension,
  removeDefaultExtension,
  runSshAutoInstallOffer,
  shouldOfferSshAutoInstall,
  sshDefaultsWriteFailure,
  updateSshDefaultExtensions,
  type SshAutoInstallOfferContext,
} from "./ssh-default-extensions.js"

const FLYWHEEL = "flywheel-core-team.flywheel"

function offerContext(overrides: Partial<SshAutoInstallOfferContext> = {}): SshAutoInstallOfferContext {
  return {
    isRemoteWindow: false,
    remoteSshInstalled: true,
    alreadyOffered: false,
    defaultExtensions: [],
    extensionId: FLYWHEEL,
    ...overrides,
  }
}

describe("SSH default extensions", () => {
  test("removes all case variants without reordering other defaults", () => {
    const defaults = ["vendor.one", FLYWHEEL, "vendor.two", "Flywheel-Core-Team.Flywheel"]
    assert.deepEqual(removeDefaultExtension(defaults, FLYWHEEL), ["vendor.one", "vendor.two"])
  })

  test("does not duplicate an existing extension with different casing", () => {
    assert.deepEqual(addDefaultExtension(["Flywheel-Core-Team.Flywheel"], FLYWHEEL), [
      "Flywheel-Core-Team.Flywheel",
    ])
  })

  test("does not offer in a remote window", () => {
    assert.equal(shouldOfferSshAutoInstall(offerContext({ isRemoteWindow: true })), false)
  })

  test("does not offer without Remote SSH", () => {
    assert.equal(shouldOfferSshAutoInstall(offerContext({ remoteSshInstalled: false })), false)
  })

  test("does not repeat an offer the user already answered", () => {
    assert.equal(shouldOfferSshAutoInstall(offerContext({ alreadyOffered: true })), false)
  })

  test("does not offer when Flywheel is already a default extension", () => {
    assert.equal(
      shouldOfferSshAutoInstall(offerContext({ defaultExtensions: ["Flywheel-Core-Team.Flywheel"] })),
      false,
    )
  })
})

describe("SSH default extension updates", () => {
  test("requires Remote SSH when enabling automatic installation", async () => {
    let wrote = false
    const result = await updateSshDefaultExtensions({
      enabled: true,
      remoteSshInstalled: false,
      defaultExtensions: [],
      extensionId: FLYWHEEL,
      write: () => {
        wrote = true
        return Promise.resolve()
      },
    })

    assert.deepEqual(result, { ok: false, reason: "remote_ssh_missing" })
    assert.equal(wrote, false)
  })

  test("writes nothing when disabling without Remote SSH, because VS Code refuses the setting", async () => {
    let wrote = false
    const result = await updateSshDefaultExtensions({
      enabled: false,
      remoteSshInstalled: false,
      defaultExtensions: ["vendor.one", FLYWHEEL],
      extensionId: FLYWHEEL,
      write: () => {
        wrote = true
        return Promise.resolve()
      },
    })

    assert.deepEqual(result, { ok: false, reason: "remote_ssh_missing" })
    assert.equal(wrote, false)
  })

  test("an accepted offer appends Flywheel and records the answer before confirmation", async () => {
    const context = offerContext({ defaultExtensions: ["vendor.one", "vendor.two"] })
    assert.equal(shouldOfferSshAutoInstall(context), true)
    const steps: string[] = []
    await runSshAutoInstallOffer({
      ask: async () => "accept",
      enable: async () => (await updateSshDefaultExtensions({
        ...context,
        enabled: true,
        write: async (extensions) => { steps.push(...extensions) },
      })).ok,
      recordOffered: async () => { steps.push("record") },
      confirm: () => { steps.push("confirm") },
    })
    assert.deepEqual(steps, ["vendor.one", "vendor.two", FLYWHEEL, "record", "confirm"])
  })

  test("disabling removes only Flywheel, regardless of casing", async () => {
    const writes: (readonly string[])[] = []
    const result = await updateSshDefaultExtensions({
      ...offerContext({ defaultExtensions: ["vendor.one", "Flywheel-Core-Team.Flywheel", "vendor.two"] }),
      enabled: false,
      write: async (extensions) => { writes.push(extensions) },
    })
    assert.deepEqual(result, { ok: true })
    assert.deepEqual(writes, [["vendor.one", "vendor.two"]])
  })

  test("a rejected settings write reports the cause and leaves the offer unanswered", async () => {
    const failure = new Error("read only")
    let rejected: unknown
    await runSshAutoInstallOffer({
      ask: async () => "accept",
      enable: async () => {
        const result = await updateSshDefaultExtensions({
          ...offerContext(),
          enabled: true,
          write: () => Promise.reject(failure),
        })
        if (!result.ok && result.reason === "write_failed") rejected = result.cause
        return result.ok
      },
      recordOffered: async () => assert.fail("recorded a failed write"),
      confirm: () => assert.fail("confirmed a failed write"),
    })
    assert.equal(rejected, failure)
  })

  test("records a decline without installing or confirming", async () => {
    let recorded = false
    await runSshAutoInstallOffer({
      ask: async () => "decline",
      enable: async () => assert.fail("enabled after decline"),
      recordOffered: async () => { recorded = true },
      confirm: () => assert.fail("confirmed after decline"),
    })
    assert.equal(recorded, true)
  })

  test("names the cause of a refused settings write in plain words", () => {
    const vsCodeError = (message: string) => Object.assign(new Error(message), { name: "CodeExpectedError" })
    const locked = sshDefaultsWriteFailure(vsCodeError("Error while writing to User Settings. Unable to write file 'vscode-userdata:/u/settings.json' (NoPermissions (FileSystemError): Error: EPERM: operation not permitted, rename '/u/settings.json.vsctmp')"))
    assert.equal(locked, "VS Code could not write your user settings file. Make sure the file is not locked or read-only, then try again.")
    assert.equal(sshDefaultsWriteFailure(vsCodeError("Unable to write to User Settings because remote.SSH.defaultExtensions is not a registered configuration.")), "VS Code saves this setting only while the Remote - SSH extension is installed.")
    assert.equal(sshDefaultsWriteFailure(vsCodeError("Unable to write into user settings. Please open the user settings to correct errors/warnings in it and try again.")), "Your user settings file has errors. Correct them, then try again.")
    assert.equal(sshDefaultsWriteFailure(vsCodeError("Unable to write into user settings because the file has unsaved changes. Please save the user settings file first and then try again.")), "Your user settings file has unsaved changes. Save it, then try again.")
    assert.equal(sshDefaultsWriteFailure("something else"), "VS Code could not save your user settings.")
  })
})
