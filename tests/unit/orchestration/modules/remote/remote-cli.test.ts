import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, realpathSync, symlinkSync } from "node:fs"
import { join } from "node:path"

import { createAccountProjectRegistry } from "../../../../../src/orchestration/app-service/account/account-project-registry.js"
import type { AccountServiceInstallation } from "../../../../../src/orchestration/app-service/account/installation/account-service-platform.js"
import { runDevices, runPair, runProjects, runStatus } from "../../../../../src/orchestration/modules/remote/cli/index.js"
import { mutateRemotePairingStore, readRemotePairingStore } from "../../../../../src/orchestration/modules/remote/remote-pairing-store.js"
import type { AccountModuleAnswerHandler, AccountModuleRequest } from "../../../../../src/protocol/runtime/account-attach.js"
import type { RemoteAccountAnswer } from "../../../../../src/protocol/modules/remote/account-requests.js"
import { temporaryDirectories, projectFolders } from "../../../../helpers/directories.js"
import { unusedLauncher } from "../../../cli/account-service/_serve-fixtures.js"
import { installationOf } from "../../app-service/_account-service-fixtures.js"

const temporaryDirectory = temporaryDirectories()

/** An installation whose registration is `installed` and whose logind
 *  reading names `lingerOffFor`. */
const installation = (installed: boolean | null, lingerOffFor: string | undefined): AccountServiceInstallation => installationOf({ installed: async () => installed, lingerOffFor: async () => lingerOffFor })

/** The lines `flywheel remote status` prints for a fresh account. */
async function statusLines(of: AccountServiceInstallation): Promise<string[]> {
  const accountHome = temporaryDirectory("fw-remote-status-")
  const lines: string[] = []
  const directories = { accountHome, userDataRoot: join(accountHome, ".flywheel"), ...projectFolders(accountHome), executionCwd: accountHome }
  await runStatus(directories, unusedLauncher(), { log: (line) => { lines.push(line) }, error: (line) => { lines.push(line) } }, of)
  return lines
}

describe("flywheel remote status", () => {
  test("follows Process initiation with the logout notice while lingering is off for the account", async () => {
    const lines = await statusLines(installation(true, "wes"))

    expect(lines.slice(-2)).toEqual([
      "Process initiation: on",
      "Flywheel stops when you log out, because lingering is off for wes. To keep Flywheel running after you log out, run `sudo loginctl enable-linger wes` on this machine.",
    ])
  })

  test.each([
    ["Process initiation is off", false, "wes", "Process initiation: off"],
    ["nothing can register the service", null, "wes", "Process initiation: unavailable"],
    ["logind names no account", true, undefined, "Process initiation: on"],
  ] as const)("prints no notice when %s", async (_case, installed, lingerOffFor, reading) => {
    expect((await statusLines(installation(installed, lingerOffFor))).at(-1)).toBe(reading)
  })
})

const PHONE = { id: "phone", label: "Phone", publicKey: "AAAA", pairedAt: 0 }

function account() {
  const accountHome = temporaryDirectory("fw-remote-cli-")
  const directories = { accountHome, userDataRoot: join(accountHome, ".flywheel"), ...projectFolders(accountHome), executionCwd: accountHome }
  const lines: string[] = []
  const errors: string[] = []
  return { directories, lines, errors, io: { log: (line: string) => { lines.push(line) }, error: (line: string) => { errors.push(line) } } }
}

/** The lane's account service as a command reaches it: it records each
 *  request and answers it with the answers `answer` returns. */
function accountService(answer: (request: AccountModuleRequest) => readonly RemoteAccountAnswer[] | Error) {
  const received: AccountModuleRequest[] = []
  const accountRequest = async (request: AccountModuleRequest, onAnswer: AccountModuleAnswerHandler): Promise<void> => {
    received.push(request)
    const answers = answer(request)
    if (answers instanceof Error) throw answers
    for (const next of answers) onAnswer(next)
  }
  return { accountRequest, received }
}

const committed = (): readonly RemoteAccountAnswer[] => [{ type: "result", kind: "committed" }]

const exitCode = process.exitCode ?? 0
afterEach(() => { process.exitCode = exitCode })

describe("flywheel remote devices revoke", () => {
  async function pairedAccount() {
    const fixture = account()
    await mutateRemotePairingStore(fixture.directories.userDataRoot, "dev", (store) => { store.devices = [PHONE] })
    await mutateRemotePairingStore(fixture.directories.userDataRoot, "installed", (store) => { store.devices = [PHONE] })
    return fixture
  }

  test("sends the revoke to the account service without writing to either pairing store", async () => {
    const { directories, lines, io } = await pairedAccount()
    const service = accountService(committed)

    await runDevices(["revoke", PHONE.id], { directories, accountRequest: service.accountRequest }, io)

    expect(service.received).toEqual([{ type: "remote.device.revoke", deviceId: PHONE.id }])
    expect(lines).toEqual([`Revoked ${PHONE.id}`])
    // The service is the store's one live writer; the command wrote nothing.
    expect(readRemotePairingStore(directories.userDataRoot, "installed").devices).toEqual([PHONE])
    expect(readRemotePairingStore(directories.userDataRoot, "dev").devices).toEqual([PHONE])
  })

  test("states the reason and fails when the account service refuses the revoke", async () => {
    const { directories, errors, io } = account()
    const service = accountService(() => [{ type: "result", kind: "rejected", message: "No paired device has the id unknown" }])

    await runDevices(["revoke", "unknown"], { directories, accountRequest: service.accountRequest }, io)

    expect(errors).toEqual(["No paired device has the id unknown"])
    expect(process.exitCode).toBe(1)
  })

  test("states the reason and fails when no account service can serve the revoke", async () => {
    const { directories, errors, io } = await pairedAccount()
    const service = accountService(() => new Error("The remote module is off for this account."))

    await runDevices(["revoke", PHONE.id], { directories, accountRequest: service.accountRequest }, io)

    expect(errors).toEqual(["The remote module is off for this account."])
    expect(process.exitCode).toBe(1)
    expect(readRemotePairingStore(directories.userDataRoot, "dev").devices).toEqual([PHONE])
  })
})

test("remote projects and status show only the command's lane", async () => {
  const { directories, lines, io } = account()
  const registry = createAccountProjectRegistry({ ...directories, lane: "installed" })
  try {
    registry.record({ projectRoot: temporaryDirectory("installed-only-"), label: "Other" })
    await runProjects([], { directories, accountRequest: accountService(committed).accountRequest }, io)
    await runStatus(directories, unusedLauncher(), io, installation(false, undefined))
    expect(lines[0]).toContain("No projects")
    expect(lines).toContain("Projects:  0")
  } finally {
    await registry.dispose()
  }
})

describe("flywheel remote projects forget", () => {
  test("sends the forget to the account service by the project's root", async () => {
    const { directories, lines, io } = account()
    const projectRoot = join(realpathSync.native(directories.accountHome), "project")
    const service = accountService(committed)

    await runProjects(["forget", projectRoot], { directories, accountRequest: service.accountRequest }, io)

    expect(service.received).toEqual([{ type: "remote.project.forget", projectRoot }])
    expect(lines).toEqual([`Forgot ${projectRoot}`])
  })

  test.each([["the current folder", ".", ""], ["a relative path", "project", ".."], ["a link", "link", ".."]] as const)("names the recorded folder when the person gives %s", async (_form, given, from) => {
    const { directories, io } = account()
    const projectRoot = join(directories.accountHome, "project")
    mkdirSync(projectRoot)
    symlinkSync(projectRoot, join(directories.accountHome, "link"), "junction")
    const service = accountService(committed)

    await runProjects(["forget", given], { directories: { ...directories, executionCwd: join(projectRoot, from) }, accountRequest: service.accountRequest }, io)

    expect(service.received).toEqual([{ type: "remote.project.forget", projectRoot: realpathSync.native(projectRoot) }])
  })
})

describe("flywheel remote pair", () => {
  const pairing: RemoteAccountAnswer = { type: "pairing", code: "https://remote.example.test/pair#code", expiresAt: Date.now() + 60_000 }

  test("shows the account service's code, narrates the relay, and reports the device that pairs", async () => {
    const { directories, lines, errors, io } = account()
    const service = accountService(() => [pairing, { type: "relay", connection: "connecting", lastError: null }, { type: "relay", connection: "connected", lastError: null }, { type: "paired", label: "Laptop" }])

    await runPair([], { directories, accountRequest: service.accountRequest }, io)

    expect(service.received).toEqual([{ type: "remote.pair.open" }])
    // The relay refuses a device until the machine is attached, so a link shown
    // earlier fails for a reader as fast as setup.
    expect(lines.filter((line) => line === pairing.code || line.startsWith("Relay: ") || line.startsWith("Attached"))).toEqual(["Relay: connecting", pairing.code, "Attached to the relay; waiting for a device..."])
    expect(lines).toContain("If Flywheel is on your phone's Home Screen, open it, open Machines, and tap Scan a code.")
    expect(lines.at(-1)).toBe("Paired Laptop.")
    expect(errors).toEqual([])
  })

  test("requests the named relay and fails when the window expires with no device", async () => {
    const { directories, errors, io } = account()
    const service = accountService(() => [pairing, { type: "expired" }])

    await runPair(["--relay", "wss://other.example.test"], { directories, accountRequest: service.accountRequest }, io)

    expect(service.received).toEqual([{ type: "remote.pair.open", relayUrl: "wss://other.example.test" }])
    expect(errors).toEqual(["The pairing window closed without a device pairing."])
    expect(process.exitCode).toBe(1)
  })
})
