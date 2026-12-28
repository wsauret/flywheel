import { afterEach, describe, expect, test } from "bun:test"
import { Redacted } from "effect"
import { readFileSync, realpathSync } from "node:fs"
import { join } from "node:path"

import { authDir } from "../../../../../src/infra/platform/files/paths.js"
import { loadAuthStoreWithDiagnostics } from "../../../../../src/infra/providers/auth/store/auth-store.js"
import { AuthProfileManager } from "../../../../../src/orchestration/auth/auth-profile-manager.js"
import { resolveSessionAuthProfile } from "../../../../../src/orchestration/auth/session-auth-profile.js"
import type { MachineSetupHost } from "../../../../../src/orchestration/module-contract/cli-contribution.js"
import { installedCredentialProviderIds, installedCredentialSlotClassifier } from "../../../../../src/orchestration/module-contract/module-composition.js"
import { openMachineAccount } from "../../../../../src/orchestration/modules/remote/cli/account/machine-account.js"
import { serveMachineAccount } from "../../../../../src/orchestration/modules/remote/cli/account/machine-account-service.js"
import { sendProfile, type SendTerminal, type SentProfile } from "../../../../../src/orchestration/modules/remote/terminal/profile-send.js"
import { temporaryDirectories, projectFolders } from "../../../../helpers/directories.js"
import { fakeFetch } from "../../../../helpers/fake-fetch.js"
import { installCustomProviders } from "../../../../helpers/custom-providers.js"
import { refusingLauncher } from "../../../../helpers/launcher-fake.js"

/** The account of a machine reached over SSH before any project exists there
 *  (PI-REMOTE-037). The client and the server run against each other in
 *  memory: the fake host pipes the client's stdin into the server and the
 *  server's lines back, as SSH does. */

const temporary = temporaryDirectories()
const noModels = { kind: "read", manualProviders: new Set<string>(), providers: new Map() } as const
const DESTINATION = { machine: "box", project: "box" }

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

function machine(banner: readonly string[] = []) {
  const accountHome = realpathSync(temporary("fw-machine-"))
  const directories = { accountHome, userDataRoot: join(accountHome, ".flywheel"), ...projectFolders(accountHome), executionCwd: accountHome }
  const commands: string[] = []
  const lines: string[] = []
  const dropped = Promise.withResolvers<number>()
  let lost = false
  const host: MachineSetupHost = {
    async start(command, terminal, stdin) {
      if (stdin === undefined || Redacted.isRedacted(stdin)) throw new Error("The requests must travel as they are made")
      commands.push(command)
      const output = (line: string): void => {
        if (lost) return
        lines.push(line)
        terminal.output(line)
      }
      for (const line of banner) output(line)
      const input = new ReadableStream<Uint8Array>({
        async start(controller) {
          for await (const part of stdin) controller.enqueue(Redacted.value(part))
          controller.close()
        },
      })
      const served = serveMachineAccount({ directories, launcher: { scope: refusingLauncher } }, input, output).then(() => 0)
      return { exited: Promise.race([served, dropped.promise]), end: async () => {} }
    },
    shellQuoted: (word) => word,
    openUrl: async () => false,
    print: () => {},
    error: () => {},
  }
  return { host, directories, commands, lines, lose: () => { lost = true }, drop: () => { dropped.resolve(255) } }
}

function sender(interactive = false) {
  const printed: string[] = []
  const io: SendTerminal = {
    interactive, print: (line) => { printed.push(line) },
    // The person leaves a question before the sign-in at its default, and waits at the one beside the page.
    prompt: async (_question, options) => options?.signal === undefined ? "" : await new Promise<string>(() => {}),
    openUrl: async () => false,
  }
  return { io, printed }
}

function keyed(providerId: string, displayName: string, key: string, models: SentProfile["models"]): SentProfile {
  return { displayName: "Work", providers: [{ providerId, displayName, credential: { kind: "keys", keys: [Redacted.make(key)] } }], models }
}

describe("the account of a machine over SSH", () => {
  test("a profile's API key reaches a new home, under the same name and its lowercase id, as the default profile", async () => {
    const { host, directories, commands, lines } = machine(["Welcome to the machine", '{"kind":"notice"}'])
    const account = await openMachineAccount(host)
    const { io, printed } = sender()
    try {
      expect(account.home).toBe(directories.accountHome)
      expect(await account.exists([directories.userDataRoot, join(directories.accountHome, "absent")])).toEqual([true, false])
      expect(await sendProfile(account.runtime, keyed("exa", "Exa", "exa-secret", noModels), DESTINATION, io)).toBe(true)
    } finally {
      await account.close()
    }
    expect(printed).toEqual(["Work is now the default profile on box.", "Exa: copied"])
    const profile = await new AuthProfileManager({ userDataRoot: directories.userDataRoot, projectRoot: directories.projectRoot, env: {} }).resolve()
    expect({ id: profile.id, displayName: profile.displayName, source: profile.source }).toEqual({ id: "work", displayName: "Work", source: "sticky" })
    const { store } = loadAuthStoreWithDiagnostics(authDir(directories.userDataRoot, "work"), installedCredentialProviderIds(), installedCredentialSlotClassifier(), false)
    expect(store.exa).toMatchObject({ type: "api_key", key: "exa-secret" })
    expect([...commands, ...lines, ...printed].join("\n")).not.toContain("exa-secret")
  })

  test("the sent settings bring the profile's roles and a custom provider that the next key signs in to", async () => {
    const { host, directories } = machine()
    const account = await openMachineAccount(host)
    const { io, printed } = sender()
    const settings = `
[custom_providers.acme]
base_url = "https://models.example.test/v1"
models = ["m1", "m2"]
[profiles.job.roles.chat]
model = "m1"
`
    try {
      expect(await account.adoptProfile({ id: "job", displayName: "Work", retired: [] })).toBe("job")
      expect(await account.adoptSettings(Redacted.make(settings), { from: "job", to: "job" })).toBe(2)
      const models = { kind: "read", manualProviders: new Set<string>(), providers: new Map([["acme", { enabled: [], disabled: ["m2"], preferFreeRoutes: false }]]) } as const
      expect(await sendProfile(account.runtime, keyed("acme", "Acme", "acme-secret", models), { ...DESTINATION, profileId: "job" }, io)).toBe(true)
      const { auth } = await account.runtime.query({ type: "authStatusSnapshot", scope: { kind: "defaults" } })
      expect(auth.profile).toMatchObject({ id: "job", displayName: "Work" })
      const view = await account.runtime.query({ type: "provider_models.query", profileId: "job", target: { kind: "singleton", providerId: "acme" } })
      expect(view.rows.map(({ modelId, checked }) => [modelId, checked])).toEqual([["m1", true], ["m2", false]])
    } finally {
      await account.close()
      installCustomProviders([])
    }
    expect(printed).toEqual(["Work is now the default profile on box.", "Acme: copied", "Model settings: copied"])
    expect(Bun.TOML.parse(readFileSync(join(directories.userDataRoot, "flywheel.toml"), "utf8"))).toMatchObject({ profiles: { job: { roles: { chat: { model: "m1" } } } } })
  })

  /** The profile that a copied chat which names `authProfileId` runs on, by the resolver that a session uses. */
  function profileOfChat(directories: ReturnType<typeof machine>["directories"], authProfileId: string) {
    const auth = new AuthProfileManager({ userDataRoot: directories.userDataRoot, projectRoot: directories.projectRoot, env: {} }).inspect()
    const { effectiveId } = resolveSessionAuthProfile({ authProfileId }, auth)
    return auth.availableProfiles.find(({ id }) => id === effectiveId)
  }

  test("a renamed, a retired and a renamed default profile keep the ids that copied chats name", async () => {
    const { host, directories } = machine()
    const account = await openMachineAccount(host)
    const { io } = sender()
    try {
      expect(await account.adoptProfile({ id: "work", displayName: "Office", retired: ["older"] })).toBe("work")
      // The person gave the first name to a later profile. The two never mix.
      expect(await account.adoptProfile({ id: "work-2", displayName: "Work", retired: [] })).toBe("work-2")
      expect(await account.adoptProfile({ id: "default", displayName: "Personal", retired: [] })).toBe("default")
      expect(await sendProfile(account.runtime, { ...keyed("exa", "Exa", "exa-secret", noModels), displayName: "Office" }, { ...DESTINATION, profileId: "work" }, io)).toBe(true)
    } finally { await account.close() }
    expect(["work", "older", "work-2", "default"].map((id) => profileOfChat(directories, id))).toEqual([
      { id: "work", displayName: "Office" }, { id: "work", displayName: "Office" }, { id: "work-2", displayName: "Work" }, { id: "default", displayName: "Personal" },
    ])
    const { store } = loadAuthStoreWithDiagnostics(authDir(directories.userDataRoot, "work"), installedCredentialProviderIds(), installedCredentialSlotClassifier(), false)
    expect(store.exa).toMatchObject({ key: "exa-secret" })
  })

  test("a profile that the machine has takes the sent ids, and one with an account keeps its name and its own id", async () => {
    const { host, directories } = machine()
    const own = new AuthProfileManager({ userDataRoot: directories.userDataRoot, projectRoot: directories.projectRoot, env: {} })
    for (const name of ["Office", "Mine"]) {
      const access = await own.create(name).then(() => own.select(name.toLowerCase())).then(() => own.acquireAccess())
      access.writeFile("auth.json", JSON.stringify({ exa: { type: "api_key", key: "machine-key" } }))
      access.close()
    }
    const account = await openMachineAccount(host)
    try {
      // The machine's empty Default yields to the profile that this computer moved its own Default to.
      expect(await account.adoptProfile({ id: "work", displayName: "office", retired: ["default", "mine"] })).toBe("office")
      expect(await account.adoptProfile({ id: "mine", displayName: "Theirs", retired: [] })).toBe("mine")
    } finally { await account.close() }
    expect(["work", "default", "mine"].map((id) => profileOfChat(directories, id))).toEqual([
      { id: "office", displayName: "Office" }, { id: "office", displayName: "Office" }, { id: "mine", displayName: "Mine" },
    ])
  })

  test("the end of a sign-in on the machine reaches the person's terminal", async () => {
    // The code expires before the person approves it, which ends the sign-in with no answer from this computer.
    globalThis.fetch = fakeFetch(async () => Response.json({ device_code: "device", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", expires_in: 0.01, error: "authorization_pending" }))
    const { host } = machine()
    const account = await openMachineAccount(host)
    const { io, printed } = sender(true)
    try {
      const profile: SentProfile = { displayName: "Work", providers: [{ providerId: "github_copilot", displayName: "GitHub Copilot", credential: { kind: "sign-in" } }], models: noModels }
      expect(await sendProfile(account.runtime, profile, DESTINATION, io)).toBe(false)
    } finally {
      await account.close()
    }
    expect(printed).toEqual([
      "Work is now the default profile on box.",
      "GitHub Copilot: open https://github.com/login/device and enter the code ABCD-1234.",
      expect.stringMatching(/^GitHub Copilot: skipped: .*timed out/),
    ])
  })

  test("the machine cancels the sign-in that runs when the connection closes", async () => {
    let stopped = false
    const asked = Promise.withResolvers<void>()
    globalThis.fetch = fakeFetch((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => { stopped = true; reject(new Error("aborted")) })
      asked.resolve()
    }))
    const { host } = machine()
    const account = await openMachineAccount(host)
    const step = await account.runtime.dispatch({ type: "auth.login", providerId: "github_copilot" })
    if (step.kind !== "prompt") throw new Error(`expected a question, got ${step.kind}`)
    const next = account.runtime.dispatch({ type: "auth.login.answer", providerId: "github_copilot", operationId: step.operationId, answer: "" }).then(() => "answered", () => "rejected")
    await asked.promise
    await account.close()
    expect(stopped).toBe(true)
    expect(await next).toBe("rejected")
  })

  test("a request that waits rejects when SSH ends", async () => {
    const { host, lose, drop } = machine()
    const account = await openMachineAccount(host)
    lose()
    const waiting = account.exists(["/"])
    drop()
    await expect(waiting).rejects.toThrow("The SSH connection to the machine ended")
    await expect(account.exists(["/"])).rejects.toThrow("The SSH connection to the machine ended")
    await account.close()
  })
})
