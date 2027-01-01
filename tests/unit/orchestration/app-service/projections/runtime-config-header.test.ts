import { describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Schema } from "effect"
import { projectSettingsFile } from "../../../../../src/infra/platform/files/paths.js"
import { projectEntryDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { createRuntimeConfigOwner } from "../../../../../src/orchestration/config/runtime-config-owner.js"
import { createRuntimeConfigProjection } from "../../../../../src/orchestration/app-service/projections/runtime-config-projection.js"
import { RuntimeConfigMutationSchema, RuntimeConfigSnapshotResultSchema } from "../../../../../src/protocol/settings/runtime-config-protocol-schemas.js"
import type { RuntimeConfigMutation } from "../../../../../src/protocol/settings/runtime-config-protocol-types.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

const PROJECT = "/scratch/project"
const ACCOUNT = "/scratch/account"
const temporaryDirectory = temporaryDirectories()
type ProjectWrite = Extract<RuntimeConfigMutation, { readonly target: { readonly kind: "project" } }>
/** A header write as a client sends it, through the schema that the runtime decodes it with. */
const headerWrite = (setting: Extract<ProjectWrite["setting"], { readonly id: "header" | "headerTabs" }>) =>
  Schema.decodeUnknownSync(RuntimeConfigMutationSchema)({ type: "config.mutate", target: { kind: "project" }, setting })

describe("the header of a project", () => {
  test("each project has its own header: the default until it is set, and an edit in one project leaves the other's bytes and view", async () => {
    const configPath = join(temporaryDirectory("config-header-"), "flywheel.toml")
    const other = '[projects."/scratch/other"] # work\nheader = ["ci", "pull-request"] # both\n'
    writeFileSync(configPath, other)
    const owner = await createRuntimeConfigOwner({ configPath, watch: false, env: {} })
    const attached = createRuntimeConfigProjection({ owner, userDataRoot: ACCOUNT, projectRoot: PROJECT, publish: () => {} })
    const neighbour = createRuntimeConfigProjection({ owner, userDataRoot: ACCOUNT, projectRoot: "/scratch/other", publish: () => {} })
    const headerOf = ({ view }: typeof attached) => { const { header, headerTabs } = view().values; return { header, headerTabs } }
    try {
      const defaults = ["project", "context", "money-spent", "subscription-value", "time", "token-speed"]
      expect(headerOf(attached)).toEqual({ header: defaults, headerTabs: 1 })
      expect(headerOf(neighbour)).toEqual({ header: ["ci", "pull-request"], headerTabs: 1 })

      expect((await attached.mutate(headerWrite({ id: "headerTabs", expected: { kind: "value", value: 1 }, desired: 3 }))).kind).toBe("committed")
      expect(readFileSync(configPath, "utf8")).toBe(`projects.${JSON.stringify(PROJECT)}.header_tabs = 3\n${other}`)
      expect(headerOf(attached)).toEqual({ header: defaults, headerTabs: 3 })
      expect((await attached.mutate(headerWrite({ id: "header", expected: { kind: "value", value: defaults }, desired: [] }))).kind).toBe("committed")
      expect(readFileSync(configPath, "utf8")).toEndWith(`\n${other}`)
      expect(headerOf(attached)).toEqual({ header: [], headerTabs: 3 })
      await neighbour.refresh()
      expect(headerOf(neighbour)).toEqual({ header: ["ci", "pull-request"], headerTabs: 1 })

      const stale = await attached.mutate(headerWrite({ id: "header", expected: { kind: "value", value: defaults }, desired: ["time"] }))
      expect(stale.kind).toBe("stale")
      expect(headerOf(attached)).toEqual({ header: [], headerTabs: 3 })
    } finally {
      await attached.dispose()
      await neighbour.dispose()
      await owner.dispose()
    }
  })

  test("an unknown reading stays in its project's list through edits, warns once in that project only, and Reset to defaults leaves the header", async () => {
    const configPath = join(temporaryDirectory("config-header-unknown-"), "flywheel.toml")
    const table = (header: string) => `[projects.${JSON.stringify(PROJECT)}]\nheader = ${header} # mine\n`
    writeFileSync(configPath, "")
    const owner = await createRuntimeConfigOwner({ configPath, watch: false, env: {} })
    const notifications: unknown[] = []
    const elsewhere: unknown[] = []
    const attached = createRuntimeConfigProjection({ owner, userDataRoot: ACCOUNT, projectRoot: PROJECT, publish: () => {}, notify: (operation) => { notifications.push(operation) } })
    const neighbour = createRuntimeConfigProjection({ owner, userDataRoot: ACCOUNT, projectRoot: "/scratch/other", publish: () => {}, notify: (operation) => { elsewhere.push(operation) } })
    try {
      writeFileSync(configPath, table('["time", "from-a-newer-build", "branch"]'))
      const view = await attached.refresh()
      expect(view.values.header).toEqual(["time", "from-a-newer-build", "branch"])
      expect(view.diagnostics).toEqual([{ kind: "setting", settingId: "header", reason: "unknown-entry" }])
      expect(owner.snapshot().warnings).toEqual([expect.stringContaining(`"projects.${JSON.stringify(PROJECT)}.header": from-a-newer-build.`)])
      expect(Schema.decodeUnknownSync(RuntimeConfigSnapshotResultSchema, { onExcessProperty: "error" })({ snapshotPosition: 1, config: view }).config).toEqual(view)
      const desired = ["time", "from-a-newer-build"]
      expect((await attached.mutate(headerWrite({ id: "header", expected: { kind: "value", value: view.values.header }, desired }))).kind).toBe("committed")
      expect(readFileSync(configPath, "utf8")).toBe(table('["time", "from-a-newer-build"]'))
      expect(notifications).toMatchObject([{ desired: [] }, { desired: [{ title: "Configuration needs attention" }] }])
      expect((await neighbour.refresh()).diagnostics).toEqual([])
      expect(elsewhere).toMatchObject([{ desired: [] }])

      expect((await attached.mutate({ type: "config.reset", profileId: "work" })).kind).toBe("committed")
      expect(attached.view().values.header).toEqual(desired)
    } finally {
      await attached.dispose()
      await neighbour.dispose()
      await owner.dispose()
    }
  })

  test("the header of a project with a settings file of its own is read, written, reported, and left by a reset in that file alone", async () => {
    const userDataRoot = join(temporaryDirectory("config-header-own-file-"), ".flywheel")
    const settingsDir = projectEntryDir(userDataRoot, "project-1a2b3c4d")
    mkdirSync(settingsDir, { recursive: true, mode: 0o700 })
    const accountFile = join(userDataRoot, "flywheel.toml")
    const settingsFile = projectSettingsFile(settingsDir)
    // What the account's file still states for the project counts no more.
    const account = `[projects.${JSON.stringify(PROJECT)}]\nheader = ["branch"]\nheader_tabs = 9\n`
    writeFileSync(accountFile, account)
    writeFileSync(settingsFile, 'header = ["time", "from-a-newer-build"] # mine\nheader_tabs = 2\n')
    const owner = await createRuntimeConfigOwner({ userDataRoot, project: { projectRoot: PROJECT, settingsDir }, watch: false, env: {} })
    const attached = createRuntimeConfigProjection({ owner, userDataRoot, projectRoot: PROJECT, publish: () => {} })
    const shown = () => { const { values, diagnostics } = attached.view(); return { header: values.header, tabs: values.headerTabs, diagnostics } }
    const unknown = { kind: "setting", settingId: "header", reason: "unknown-entry" }
    const invalid = { kind: "setting", settingId: "header", reason: "invalid-value" }
    try {
      expect(shown()).toMatchObject({ header: ["time", "from-a-newer-build"], tabs: 2, diagnostics: [unknown] })

      expect((await attached.mutate(headerWrite({ id: "header", expected: { kind: "value", value: ["time", "from-a-newer-build"] }, desired: ["ci", "from-a-newer-build"] }))).kind).toBe("committed")
      expect((await attached.mutate(headerWrite({ id: "headerTabs", expected: { kind: "value", value: 2 }, desired: 0 }))).kind).toBe("committed")
      const written = 'header = ["ci", "from-a-newer-build"] # mine\nheader_tabs = 0\n'
      expect(readFileSync(settingsFile, "utf8")).toBe(written)
      expect((await attached.mutate({ type: "config.reset", profileId: "work" })).kind).toBe("committed")
      expect(readFileSync(settingsFile, "utf8")).toBe(written)
      expect(shown()).toMatchObject({ header: ["ci", "from-a-newer-build"], tabs: 0 })

      for (const line of ["header_tabs = -1", 'header = ["time", 3]']) {
        writeFileSync(settingsFile, `${line}\n`)
        await attached.refresh()
        expect(shown()).toMatchObject({ header: ["ci", "from-a-newer-build"], tabs: 0, diagnostics: [invalid] })
      }
      expect(Bun.TOML.parse(readFileSync(accountFile, "utf8"))).toMatchObject(Bun.TOML.parse(account))
    } finally {
      await attached.dispose()
      await owner.dispose()
    }
  })

  test("a header write that does not name the project is refused, and an account-wide header is an unknown key", async () => {
    const setting = { id: "header", expected: { kind: "absent" }, desired: ["time"] }
    const tabs = { id: "headerTabs", expected: { kind: "absent" }, desired: 0 }
    const accepts = Schema.is(RuntimeConfigMutationSchema)
    for (const target of [{}, { target: { kind: "workspace" } }, { target: { kind: "profile", profileId: "work" } }]) {
      expect([setting, tabs].map((candidate) => accepts({ type: "config.mutate", ...target, setting: candidate }))).toEqual([false, false])
    }
    expect([setting, tabs, { ...tabs, desired: -1 }].map((candidate) => accepts({ type: "config.mutate", target: { kind: "project" }, setting: candidate }))).toEqual([true, true, false])

    const configPath = join(temporaryDirectory("config-header-account-"), "flywheel.toml")
    writeFileSync(configPath, 'header = ["time"]\n')
    const owner = await createRuntimeConfigOwner({ configPath, watch: false, env: {} })
    try {
      expect(owner.snapshot().warnings).toEqual([expect.stringContaining('Unrecognized config key "header"')])
      expect(owner.snapshot().diagnostics).toEqual([{ kind: "document", reason: "unmapped-setting" }])
    } finally {
      await owner.dispose()
    }
  })

  test.each(["header_tabs = -1", 'header = ["time", 3]'])("%s warns on its project's Header row, which edits both settings", async (line) => {
    const configPath = join(temporaryDirectory("config-header-invalid-"), "flywheel.toml")
    writeFileSync(configPath, "")
    const owner = await createRuntimeConfigOwner({ configPath, watch: false, env: {} })
    const notifications: unknown[] = []
    const projection = createRuntimeConfigProjection({ owner, userDataRoot: ACCOUNT, projectRoot: PROJECT, publish: () => {}, notify: (operation) => { notifications.push(operation) } })
    const other = createRuntimeConfigProjection({ owner, userDataRoot: ACCOUNT, projectRoot: "/scratch/other", publish: () => {} })
    try {
      writeFileSync(configPath, `[projects.${JSON.stringify(PROJECT)}]\n${line}\n`)
      expect((await projection.refresh()).diagnostics).toEqual([{ kind: "setting", settingId: "header", reason: "invalid-value" }])
      expect(other.view().diagnostics).toEqual([])
      expect(notifications).toMatchObject([{ desired: [] }, { desired: [{ title: "Configuration needs attention" }] }])
      writeFileSync(configPath, "")
      expect((await projection.refresh()).diagnostics).toEqual([])
      expect(notifications).toMatchObject([{ desired: [] }, { desired: [{ title: "Configuration needs attention" }] }, { desired: [] }])
    } finally {
      await projection.dispose()
      await other.dispose()
      await owner.dispose()
    }
  })
})
