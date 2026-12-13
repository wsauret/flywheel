import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { AuthProfileManager } from "../../../../../src/orchestration/auth/auth-profile-manager.js"
import { Schema } from "effect"
import { DEFAULT_USAGE_ALERT_THRESHOLDS, subscriptionUsageConfigSection, usageAlertThresholds } from "../../../../../src/orchestration/modules/subscription-usage/config.js"
import { configSection, installedModuleConfigSettings } from "../../../../../src/orchestration/config/schema/config-section.js"
import { installedConfigSchema, CONFIG_DEFAULTS } from "../../../../../src/orchestration/config/schema/schema.js"
import { createRuntimeConfigOwner } from "../../../../../src/orchestration/config/runtime-config-owner.js"
import { createRuntimeConfigProjection } from "../../../../../src/orchestration/app-service/projections/runtime-config-projection.js"
import { loadConfig } from "../../../../../src/orchestration/config/loader.js"
import { seedConfigDefaults } from "../../../../../src/orchestration/config/writer.js"

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function file(source: string): string {
  const root = mkdtempSync(join(tmpdir(), "usage-config-")); roots.push(root)
  const path = join(root, "flywheel.toml")
  writeFileSync(path, source)
  return path
}

describe("Usage module configuration", () => {
  test("moves Off to existing profiles only, preserves explicit choices, and retires just the deleted profile", async () => {
    const path = file("")
    const root = dirname(path)
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot: root, env: {} })
    await manager.create("Work")
    await manager.create("Home")
    writeFileSync(path, "[subscription_usage]\nalert_thresholds = []\n[subscription_usage.profiles.home]\nalert_thresholds = [80] # keep\n[profiles.unclaimed]\nallow_training_routes = true\n")
    const read = () => configSection(loadConfig(path, {}).config, subscriptionUsageConfigSection)
    expect(read()).toEqual({ profiles: { default: { alert_thresholds: [] }, work: { alert_thresholds: [] }, home: { alert_thresholds: [80] } } })
    expect(readFileSync(path, "utf8")).toContain("[80] # keep")
    await manager.create("New")
    expect((await manager.delete("work", undefined, "home")).ok).toBe(true)
    expect(read()).toEqual({ profiles: { default: { alert_thresholds: [] }, home: { alert_thresholds: [80] } } })
  })

  test("profiles created before startup do not inherit an account choice or reuse a configured id", async () => {
    const path = file("subscription_usage = { alert_thresholds = [], profiles = { work = { alert_thresholds = [88] } } }\n")
    const root = dirname(path)
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot: root, env: {} })
    const id = await manager.create("Work")
    expect(id).toBe("work-2")
    const section = configSection(loadConfig(path, {}, root).config, subscriptionUsageConfigSection)
    expect(usageAlertThresholds(section, "work")).toEqual([88])
    expect(usageAlertThresholds(section, id)).toEqual([70, 90, 100])
    expect(usageAlertThresholds(section, "default")).toEqual([])
  })

  test("refuses malformed old or scoped thresholds without rewriting the file", () => {
    for (const source of [
      "[subscription_usage]\nalert_thresholds = [90, 80]\n[subscription_usage.profiles.default]\nalert_thresholds = []\n",
      "[subscription_usage]\nalert_thresholds = []\n[subscription_usage.profiles.default]\nalert_thresholds = [0]\n",
    ]) {
      const path = file(source)
      expect(() => loadConfig(path, {}, dirname(path))).toThrow()
      expect(seedConfigDefaults({ configPath: path }).ok).toBe(false)
      expect(readFileSync(path, "utf8")).toBe(source)
    }
  })

  test("owns the threshold schema and defaults while the kernel schema contains no section", () => {
    expect(CONFIG_DEFAULTS).not.toHaveProperty(subscriptionUsageConfigSection.key)
    expect(usageAlertThresholds(configSection(CONFIG_DEFAULTS, subscriptionUsageConfigSection), "new")).toEqual(DEFAULT_USAGE_ALERT_THRESHOLDS)
    const decode = Schema.decodeUnknownSync(installedConfigSchema())
    const scoped = (values: readonly number[]) => configSection(decode({ subscription_usage: { profiles: { work: { alert_thresholds: values } } } }), subscriptionUsageConfigSection)
    expect(usageAlertThresholds(scoped([]), "work")).toEqual([])
    expect(usageAlertThresholds(scoped([]), "new")).toEqual([70, 90, 100])
    for (const invalid of [[75, 75], [95, 75], [0, 100]]) expect(() => scoped(invalid)).toThrow()
    expect(installedModuleConfigSettings().find(({ moduleId }) => moduleId === "subscription-usage")?.section).toBe(subscriptionUsageConfigSection)
  })

  test("uses the default, migrates the exact retired seed, and preserves custom values", () => {
    for (const [source, expected] of [
      ["", [70, 90, 100]],
      ["[subscription_usage]\nalert_thresholds = [75, 90, 95, 100]\n", [70, 90, 100]],
      ["[subscription_usage]\nalert_thresholds = []\n", []],
      ["[subscription_usage]\nalert_thresholds = [80, 95]\n", [80, 95]],
    ] as const) {
      const path = file(source)
      expect(seedConfigDefaults({ configPath: path })).toEqual({ ok: true })
      expect(usageAlertThresholds(configSection(loadConfig(path, {}, dirname(path)).config, subscriptionUsageConfigSection), "default")).toEqual(expected)
      const once = readFileSync(path, "utf8")
      expect(seedConfigDefaults({ configPath: path })).toEqual({ ok: true })
      expect(readFileSync(path, "utf8")).toBe(once)
    }
  })

  test("generic settings mutations preserve TOML, enforce declarations and stale values, and reset the module default", async () => {
    const path = file("# keep\n[subscription_usage]\nalert_thresholds = [80, 95] # selected\n")
    const owner = await createRuntimeConfigOwner({ configPath: path, watch: false })
    const projection = createRuntimeConfigProjection({ owner, projectRoot: "/scratch/project", publish: () => {} })
    const mutate = (key: string, expected: readonly number[], desired: readonly number[]) => projection.mutate({ type: "config.mutate", target: { kind: "profile", profileId: "default" }, setting: { id: "module", section: subscriptionUsageConfigSection.key, key, expected: { kind: "value", value: expected }, desired } })
    try {
      expect(projection.view().values.profiles.default?.moduleSections?.subscription_usage?.alert_thresholds).toEqual([80, 95])
      writeFileSync(path, "# keep\n[subscription_usage]\nalert_thresholds = [80, 95] # selected\n")
      expect((await mutate("alert_thresholds", [80, 95], [85, 100])).kind).toBe("committed")
      expect(readFileSync(path, "utf8")).toContain("alert_thresholds = [85, 100] # selected")
      expect(seedConfigDefaults({ configPath: path })).toEqual({ ok: true })
      expect(usageAlertThresholds(configSection(loadConfig(path, {}, dirname(path)).config, subscriptionUsageConfigSection), "default")).toEqual([85, 100])
      expect((await mutate("alert_thresholds", [80, 95], [90, 100])).kind).toBe("stale")
      expect((await mutate("unknown", [], [90])).kind).toBe("parse-or-decode-failed")
      expect((await mutate("alert_thresholds", [85, 100], [95, 80])).kind).toBe("parse-or-decode-failed")
      expect((await projection.mutate({ type: "config.reset", profileId: "default" })).kind).toBe("committed")
      expect(usageAlertThresholds(configSection(owner.snapshot().config, subscriptionUsageConfigSection), "default")).toEqual(DEFAULT_USAGE_ALERT_THRESHOLDS)
    } finally { projection.dispose(); await owner.dispose() }
  })

  test("disabled Usage retains the section and refuses its hidden setting writes", async () => {
    const source = 'disabled_modules = ["subscription-usage"]\n[subscription_usage]\nalert_thresholds = [80, 95]\n'
    const path = file(source)
    const owner = await createRuntimeConfigOwner({ configPath: path, watch: false })
    const projection = createRuntimeConfigProjection({ owner, projectRoot: "/scratch/project", publish: () => {} })
    try {
      expect(usageAlertThresholds(configSection(owner.snapshot().config, subscriptionUsageConfigSection), "default")).toEqual([80, 95])
      const migrated = readFileSync(path, "utf8")
      const result = await projection.mutate({ type: "config.mutate", target: { kind: "profile", profileId: "default" }, setting: { id: "module", section: subscriptionUsageConfigSection.key, key: "alert_thresholds", expected: { kind: "value", value: [80, 95] }, desired: [] } })
      expect(result.kind).toBe("parse-or-decode-failed")
      expect(readFileSync(path, "utf8")).toBe(migrated)
    } finally { projection.dispose(); await owner.dispose() }
  })
})
