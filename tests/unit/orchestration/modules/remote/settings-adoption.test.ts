import { describe, expect, test } from "bun:test"
import { Redacted } from "effect"
import { existsSync, readFileSync } from "node:fs"

import { globalConfigFile } from "../../../../../src/infra/platform/files/paths.js"
import { adoptConfigSettings, mergeSettings, portableSettings } from "../../../../../src/orchestration/modules/remote/cli/account/settings-adoption.js"
import { DEFAULT_MODULE_IDS } from "../../../../../src/protocol/runtime/module-ids.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

const temporary = temporaryDirectories()
const work = { from: "work", to: "office" }

describe("adopting another computer's settings", () => {
  test("a new home takes each setting that can hold there, and no setting of one computer or one project", () => {
    const sent = `
theme = "aura"
tabs_hint_dismissed = true
[updates]
auto_install = false
[budget]
max_invocations = 7
[custom_providers.acme]
base_url = "https://models.example.test/v1"
models = ["m1", "m2"]
[custom_providers.tunnel]
base_url = "http://127.0.0.1:9000/v1"
[local_providers.ollama]
base_url = "http://localhost:11434/v1"
[local_providers.shared]
base_url = "http://models.lan:8000/v1"
[profiles.Work]
allow_training_routes = true
[profiles.Work.roles.step-agent]
model = "m1"
effort = "high"
[profiles.other.roles.chat]
model = "m-other"
[subscription_usage.profiles.work]
alert_thresholds = [50, 90]
[auth.project_profiles]
"/workspace/tool" = "work"
[projects."/workspace/tool"]
show_build = true
[mcp]
claude_ai_connectors = true
[mcp.connectors.claude_ai_Docs]
enabled = false
[mcp.servers.docs]
url = "https://docs.example.test/mcp"
headers = { Authorization = "fixture-secret" }
[remote]
keep_awake = false
`
    const travels = portableSettings(sent, "work")
    // What stays here never leaves this computer, not even to be refused there.
    for (const stays of ["fixture-secret", "docs.example.test", "127.0.0.1", "localhost", "/workspace/tool", "keep_awake", "m-other"]) expect(travels).not.toContain(stays)
    const merged = mergeSettings("", travels, work)
    expect(Bun.TOML.parse(merged.text)).toEqual({
      theme: "aura",
      updates: { auto_install: false },
      budget: { max_invocations: 7 },
      custom_providers: { acme: { base_url: "https://models.example.test/v1", models: ["m1", "m2"] } },
      local_providers: { shared: { base_url: "http://models.lan:8000/v1" } },
      profiles: { office: { allow_training_routes: true, roles: { "workflow-agent": { model: "m1", effort: "high" } } } },
      subscription_usage: { profiles: { office: { alert_thresholds: [50, 90] } } },
      mcp: { claude_ai_connectors: true, connectors: { claude_ai_Docs: { enabled: false } } },
    })
    expect(merged.taken).toBe(10)
    // With no profile to send, the settings of every profile stay.
    expect(Bun.TOML.parse(portableSettings(sent))).not.toHaveProperty("profiles")
  })

  const withoutLearning = JSON.stringify(DEFAULT_MODULE_IDS.filter((id) => id !== "learning"))
  test.each([
    ["a modules list", `modules = ${withoutLearning}\n`, { disabled_modules: ["learning"] }],
    ["a capability_modules list", `capability_modules = ${withoutLearning}\n`, { disabled_modules: ["learning"] }],
    ["a module's own opt-out", "[self_improvement]\nenabled = false\n", { disabled_modules: ["learning"] }],
    ["root roles", `[roles.chat]
model = "m-root"
effort = "high"
[roles.step-agent]
model = "m-root"
[profiles.Work.roles.workflow-agent]
model = "m-own"
`, { profiles: { office: { roles: { chat: { model: "m-root", effort: "high" }, "workflow-agent": { model: "m-own" } } } } }],
    ["an account setting that each profile now has", "[subscription_usage]\nalert_thresholds = [50, 90]\n", { subscription_usage: { profiles: { office: { alert_thresholds: [50, 90] } } } }],
  ])("%s of an earlier release arrives in its current form", (_name, source, arrives) => {
    expect(Bun.TOML.parse(mergeSettings("", portableSettings(source, "work"), work).text)).toEqual(arrives)
  })

  test.each([
    ["is not TOML", "theme = secret-token\n", "not valid TOML"],
    ["selects an unknown module", 'modules = ["secret-token"]\n', "module selection"],
    ["states two selections", 'modules = []\ndisabled_modules = ["secret-token"]\n', "module selection"],
    ["holds an unusable retired account setting", '[subscription_usage]\nalert_thresholds = ["secret-token"]\n', "earlier release"],
  ])("a source that %s is refused with its reason and without its text", (_name, source, reason) => {
    let refusal: unknown
    try { portableSettings(source, "work") } catch (cause) { refusal = cause }
    expect(String(refusal)).toContain(reason)
    expect(String(refusal)).not.toContain("secret-token")
  })

  test("the machine keeps what it states, except the value that a new file is seeded with", () => {
    const machine = `# mine
theme = "flywheel"
[updates]
auto_install = true
[mcp]
claude_ai_connectors = false
[profiles.office.roles.chat] # pinned
model = "m9"
[local_providers.acme]
base_url = "http://localhost:8000/v1"
`
    const sent = `
theme = "aura"
show_thinking = true
[updates]
auto_install = false
[profiles.work]
allow_training_routes = true
[profiles.work.roles.chat]
model = "m1"
effort = "high"
[profiles.work.roles.explorer]
model = "m2"
[mcp]
claude_ai_connectors = true
[custom_providers.acme]
base_url = "https://models.example.test/v1"
`
    const merged = mergeSettings(machine, sent, work)
    expect(Bun.TOML.parse(merged.text)).toEqual({
      theme: "flywheel",
      show_thinking: true,
      updates: { auto_install: false },
      // A role is one choice, so this computer's effort never joins the machine's model.
      profiles: { office: { allow_training_routes: true, roles: { chat: { model: "m9" }, explorer: { model: "m2" } } } },
      // One id names one provider, whichever table declares it.
      local_providers: { acme: { base_url: "http://localhost:8000/v1" } },
      mcp: { claude_ai_connectors: false },
    })
    expect(merged.taken).toBe(4)
    expect(merged.text).toContain("# mine\n")
    expect(merged.text).toContain("[profiles.office.roles.chat] # pinned\n")
    // A second run finds nothing more to take and changes no byte.
    expect(mergeSettings(merged.text, sent, work)).toEqual({ text: merged.text, taken: 0 })
  })

  test.each([
    ["does not parse", "[custom_providers.acme]\nbase_url = secret-token\n"],
    ["does not decode", '[custom_providers.acme]\nbase_url = ["secret-token"]\n'],
  ])("text that %s writes nothing and its refusal quotes none of it", async (_name, sent) => {
    const userDataRoot = `${temporary("fw-adopt-")}/.flywheel`
    const refusal: unknown = await adoptConfigSettings(Redacted.make(sent), { userDataRoot }).then(() => undefined, (cause: unknown) => cause)
    expect(refusal).toBeInstanceOf(Error)
    expect(String(refusal)).not.toContain("secret-token")
    expect(existsSync(globalConfigFile(userDataRoot))).toBe(false)
    expect(await adoptConfigSettings(Redacted.make('theme = "aura"\n'), { userDataRoot })).toBe(1)
    expect(readFileSync(globalConfigFile(userDataRoot), "utf8")).toBe('theme = "aura"\n')
  })
})
